// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { createCommandTimeline } from "../commandTimeline";
import { createHandleRegistry } from "../handleRegistry";
import { createStuckCommands } from "../stuckCommands";

import type {
  CommandRecord,
  RevisionHistoryBurstRecord,
  StuckCommandRecord,
  UnfinishedCommandRecord,
} from "../types";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";

const ROOT = "/work/secret-repo";
const TICK_MS = 10_000;

function lockWait(): LoreEvent {
  return {
    tag: LoreEventTag.LOG,
    data: {
      level: LoreLogLevel.WARN,
      category: 0,
      timestamp: 0,
      location: "lore_base::fs::lock",
      message: `Still waiting for lock "${ROOT}/.lore/lock" held by another process after 5 seconds`,
    },
  } as unknown as LoreEvent;
}

function harness() {
  let t = 1_000_000;
  const records: Array<StuckCommandRecord | UnfinishedCommandRecord> = [];
  const commandRecords: Array<CommandRecord | RevisionHistoryBurstRecord> = [];
  const handles = createHandleRegistry();
  const timeline = createCommandTimeline({
    emit: (r) => commandRecords.push(r),
    now: () => t,
    nowIso: () => "2026-12-10T00:00:00.000Z",
    context: () => ({
      fileCount: 50,
      headRevision: 5,
      branchCount: 3,
      viewScope: "full" as const,
      sharedStore: "no" as const,
    }),
    sharedStorePathOf: () => undefined,
    handles,
    schedule: () => () => {},
  });
  let tick: (() => void) | undefined;
  const stuck = createStuckCommands({
    emit: (r) => records.push(r),
    now: () => t,
    nowIso: () => "2026-12-10T00:00:00.000Z",
    inFlight: () => timeline.watchInFlight(),
    every: (fn, ms) => {
      expect(ms).toBe(TICK_MS);
      tick = fn;
      return () => {
        tick = undefined;
      };
    },
  });
  stuck.start();
  const start = (commandId: string, command = "branchList") =>
    timeline.start(commandId, {
      command,
      lane: "shared-worker",
      correlationId: `corr-${commandId}`,
      repositoryRoot: ROOT,
      receivedAt: t,
    });
  // Advances the clock one tick at a time, firing the watchdog after each.
  const advance = (ms: number) => {
    let left = ms;
    while (left > 0) {
      const step = Math.min(TICK_MS, left);
      t += step;
      left -= step;
      if (step === TICK_MS) tick?.();
    }
  };
  return {
    timeline,
    handles,
    stuck,
    records,
    commandRecords,
    start,
    advance,
    tick: () => tick?.(),
    setTime: (ms: number) => {
      t = ms;
    },
    // Fires one tick at the given age of a command started at the harness start.
    tickAt: (ms: number) => {
      t = 1_000_000 + ms;
      tick?.();
    },
    now: () => t,
  };
}

const stuckLevels = (h: ReturnType<typeof harness>) =>
  h.records
    .filter((r): r is StuckCommandRecord => r.kind === "stuckCommand")
    .map((r) => [r.command, r.level]);

describe("stuck commands", () => {
  it("stuck: records a read at exactly 30, 60 and 120 s, once each", () => {
    const h = harness();
    h.start("a");
    h.timeline.mark("a", "dispatched");

    h.tickAt(29_999);
    expect(h.records).toEqual([]);
    h.tickAt(30_000);
    expect(stuckLevels(h)).toEqual([["branchList", 1]]);
    expect(h.records[0]).toMatchObject({
      kind: "stuckCommand",
      schemaVersion: 1,
      lane: "shared-worker",
      level: 1,
      thresholdMs: 30_000,
      ageMs: 30_000,
      wallMs: 30_000,
      phase: "waiting",
      lockHolderCandidates: [],
      files: "<1k",
      revisions: "<1k",
      branches: "<10",
    });

    h.tickAt(59_999);
    expect(h.records).toHaveLength(1);
    h.tickAt(60_000);
    h.tickAt(119_999);
    expect(stuckLevels(h)).toEqual([
      ["branchList", 1],
      ["branchList", 2],
    ]);
    h.tickAt(120_000);
    expect(stuckLevels(h)).toEqual([
      ["branchList", 1],
      ["branchList", 2],
      ["branchList", 4],
    ]);
    h.advance(600_000);
    expect(h.records).toHaveLength(3);
  });

  it("stuck: gives long-running writes 5, 10 and 20 min instead of 30 s", () => {
    const h = harness();
    h.start("sync", "revisionSync");
    h.start("clone", "repositoryClone");

    h.tickAt(30_000);
    h.tickAt(299_999);
    expect(h.records).toEqual([]);
    h.tickAt(300_000);
    expect(stuckLevels(h)).toEqual([
      ["revisionSync", 1],
      ["repositoryClone", 1],
    ]);
    expect(h.records[0]).toMatchObject({ thresholdMs: 300_000 });
    h.tickAt(599_999);
    expect(h.records).toHaveLength(2);
    h.tickAt(600_000);
    expect(h.records).toHaveLength(4);
    h.tickAt(1_199_999);
    expect(h.records).toHaveLength(4);
    h.tickAt(1_200_000);
    expect(stuckLevels(h).slice(4)).toEqual([
      ["revisionSync", 4],
      ["repositoryClone", 4],
    ]);
  });

  it("stuck: treats merge, revert, switch and commit as long-running", () => {
    const h = harness();
    for (const command of [
      "branchMergeStart",
      "revisionRevert",
      "branchSwitch",
      "revisionCommit",
      "fileStage",
    ]) {
      h.start(command, command);
    }
    h.advance(120_000);
    expect(h.records).toEqual([]);
  });

  it("stuck: skips to the highest level reached when ticks were missed", () => {
    const h = harness();
    h.start("a");
    h.setTime(h.now() + 70_000);
    h.tick();
    expect(stuckLevels(h)).toEqual([["branchList", 2]]);
    h.advance(60_000);
    expect(stuckLevels(h)).toEqual([
      ["branchList", 2],
      ["branchList", 4],
    ]);
  });

  it("stuck: never records an interactive login", () => {
    const h = harness();
    h.start("login", "authLoginInteractive");
    h.advance(600_000);
    expect(h.records).toEqual([]);
  });

  it("stuck: does not count dialog time and skips a command while one is open", () => {
    const h = harness();
    h.start("a");
    h.timeline.mark("a", "dialogStart");
    h.advance(60_000);
    expect(h.records).toEqual([]);

    h.timeline.mark("a", "dialogEnd");
    h.advance(10_000);
    h.tickAt(89_999);
    expect(h.records).toEqual([]);
    h.tickAt(90_000);
    expect(stuckLevels(h)).toEqual([["branchList", 1]]);
    expect(h.records[0]).toMatchObject({ ageMs: 30_000, wallMs: 90_000 });

    h.timeline.mark("a", "dialogStart");
    h.advance(120_000);
    expect(h.records).toHaveLength(1);
  });

  it("stuck: derives the phase and carries the lock-wait warning", () => {
    const h = harness();
    h.start("queued");
    h.start("waiting");
    h.timeline.mark("waiting", "dispatched");
    h.start("streaming");
    h.timeline.mark("streaming", "dispatched");
    h.timeline.event("streaming", lockWait());

    h.advance(40_000);

    expect(h.records.map((r) => [r.phase, r.lockWaitWarned?.lockKind])).toEqual(
      [
        ["queued", undefined],
        ["waiting", undefined],
        ["streaming", "repository"],
      ]
    );
    expect(h.records[2].lockWaitWarned).toEqual({
      atMs: 1_000_000,
      lockKind: "repository",
    });
    expect(h.records[0]).not.toHaveProperty("lockWaitWarned");
  });

  it("stuck: copies lock-holder candidates without roots or ids", () => {
    const h = harness();
    h.start("holder", "revisionSync");
    h.timeline.mark("holder", "dispatched");
    h.handles.add({
      handleId: 1,
      kind: "tree",
      repositoryRoot: ROOT,
      command: "treeOpen",
      lane: "in-process",
      openedAt: h.now(),
    });
    h.advance(1);
    h.start("victim");
    h.timeline.mark("victim", "dispatched");

    h.advance(40_000);

    const victim = h.records.find((r) => r.command === "branchList");
    expect(victim?.lockHolderCandidates).toEqual([
      {
        kind: "command",
        command: "revisionSync",
        lane: "shared-worker",
        ageMs: expect.any(Number),
      },
      {
        kind: "treeHandle",
        command: "treeOpen",
        lane: "in-process",
        ageMs: expect.any(Number),
      },
    ]);
  });

  it("stuck: records nothing for a command that ends between ticks", () => {
    const h = harness();
    h.start("a");
    h.advance(20_000);
    h.timeline.end("a", { status: 0, cancelled: false });
    h.advance(600_000);
    expect(h.records).toEqual([]);
  });

  it("stuck: stops ticking once stopped", () => {
    const h = harness();
    h.start("a");
    h.stuck.stop();
    h.advance(600_000);
    expect(h.records).toEqual([]);
  });

  it("stuck: caps the records one tick writes, oldest first, and catches up on the next tick", () => {
    const h = harness();
    const names = Array.from({ length: 25 }, (_, i) => `cmd${i}`);
    for (const name of names) {
      h.start(name, name);
      h.advance(1);
    }
    h.tickAt(30_024);
    expect(h.records.map((r) => r.command)).toEqual(names.slice(0, 20));
    h.tickAt(30_025);
    expect(h.records.map((r) => r.command)).toEqual(names);
  });

  it("stuck: records commands still in flight at quit, with highestLevel 4 once reached", () => {
    const h = harness();
    h.start("stuck", "revisionSync");
    h.timeline.mark("stuck", "dispatched");
    h.advance(1_200_000);
    h.start("fresh");
    h.start("done");
    h.timeline.end("done", { status: 0, cancelled: true });
    h.records.length = 0;

    h.stuck.recordUnfinished();

    expect(h.records).toEqual([
      expect.objectContaining({
        kind: "unfinishedCommand",
        command: "revisionSync",
        highestLevel: 4,
        thresholdMs: 300_000,
        ageMs: 1_200_000,
        phase: "waiting",
      }),
      expect.objectContaining({
        kind: "unfinishedCommand",
        command: "branchList",
        ageMs: 0,
        phase: "queued",
      }),
    ]);
    expect(h.records[1]).not.toHaveProperty("highestLevel");
    expect(h.records[0]).not.toHaveProperty("level");
  });

  it("stuck: no record carries a repository path or a command id", () => {
    const h = harness();
    const id = h.start("cmd-id-secret", "revisionSync");
    h.timeline.mark("cmd-id-secret", "dispatched");
    h.timeline.event("cmd-id-secret", lockWait());
    h.start("other-id-secret");
    h.advance(1_300_000);
    h.stuck.recordUnfinished();

    const serialized = JSON.stringify(h.records);
    expect(h.records.length).toBeGreaterThan(0);
    expect(serialized).not.toContain(ROOT);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("corr-");
    expect(serialized).not.toContain(String(id));
    for (const r of h.records) expect(r).not.toHaveProperty("token");
  });

  it("stuck: keeps the candidates captured at a lock-wait warning in the CommandRecord", () => {
    const h = harness();
    h.start("holder", "revisionSync");
    h.timeline.mark("holder", "dispatched");
    h.advance(1);
    h.start("victim");
    h.timeline.mark("victim", "dispatched");
    h.timeline.event("victim", lockWait());
    h.handles.add({
      handleId: 1,
      kind: "tree",
      repositoryRoot: ROOT,
      command: "treeOpen",
      lane: "in-process",
      openedAt: h.now(),
    });

    h.advance(30_000);
    const stuck = h.records.find((r) => r.command === "branchList");
    expect(stuck?.lockHolderCandidates.map((c) => c.kind)).toEqual([
      "command",
      "treeHandle",
    ]);
    h.timeline.end("victim", { status: 0, cancelled: false });
    h.timeline.handled("victim", h.now());

    const record = h.commandRecords.find(
      (r): r is CommandRecord =>
        r.kind === "command" && r.command === "branchList"
    );
    expect(record?.lockHolderCandidates).toEqual([
      {
        kind: "command",
        command: "revisionSync",
        lane: "shared-worker",
        ageMs: 1,
      },
    ]);
  });
});

describe("sleep", () => {
  const SLEEP_MS = 25 * 60_000;

  it("sleep: a clone in flight across a sleep is not recorded as stuck on wake", () => {
    const h = harness();
    h.start("c1", "repositoryClone");
    h.advance(20_000);
    h.stuck.suspend();
    h.setTime(h.now() + SLEEP_MS);
    h.stuck.resume();
    h.tick();
    h.advance(TICK_MS);
    expect(stuckLevels(h)).toEqual([]);
  });

  it("sleep: the slept time is taken off the age, and the threshold is reached on awake time only", () => {
    const h = harness();
    h.start("c1", "repositoryClone");
    h.advance(20_000);
    h.stuck.suspend();
    h.setTime(h.now() + SLEEP_MS);
    h.stuck.resume();
    h.advance(280_000 - TICK_MS);
    expect(stuckLevels(h)).toEqual([]);
    h.advance(TICK_MS);
    const [record] = h.records.filter(
      (r): r is StuckCommandRecord => r.kind === "stuckCommand"
    );
    expect(record).toMatchObject({
      level: 1,
      ageMs: 300_000,
      sleptMs: SLEEP_MS,
      wallMs: 300_000 + SLEEP_MS,
    });
  });

  it("sleep: a tick that runs on wake before the resume event records nothing", () => {
    const h = harness();
    h.start("r1");
    h.advance(20_000);
    h.stuck.suspend();
    h.setTime(h.now() + SLEEP_MS);
    h.tick();
    expect(stuckLevels(h)).toEqual([]);
    h.stuck.resume();
    h.tick();
    expect(stuckLevels(h)).toEqual([]);
  });

  it("sleep: a command started after the sleep is unaffected", () => {
    const h = harness();
    h.stuck.suspend();
    h.setTime(h.now() + SLEEP_MS);
    h.stuck.resume();
    h.start("r1");
    h.advance(30_000);
    expect(h.records.filter((r) => r.kind === "stuckCommand")).toMatchObject([
      { level: 1, ageMs: 30_000, sleptMs: 0 },
    ]);
  });

  it("sleep: a command still in flight at quit reports its age without the sleep", () => {
    const h = harness();
    h.start("c1", "repositoryClone");
    h.advance(20_000);
    h.stuck.suspend();
    h.setTime(h.now() + SLEEP_MS);
    h.stuck.resume();
    h.stuck.recordUnfinished();
    expect(
      h.records.filter((r) => r.kind === "unfinishedCommand")
    ).toMatchObject([{ ageMs: 20_000, sleptMs: SLEEP_MS }]);
  });
});

describe("sleep accounting", () => {
  it("sleep: sleep inside a closed dialog is not taken off twice", () => {
    const h = harness();
    h.start("r1");
    h.setTime(h.now() + 5_000);
    h.timeline.mark("r1", "dialogStart");
    h.setTime(h.now() + 5_000);
    h.stuck.suspend();
    h.setTime(h.now() + 60_000);
    h.stuck.resume();
    h.setTime(h.now() + 5_000);
    h.timeline.mark("r1", "dialogEnd");
    h.setTime(h.now() + 5_000);
    h.stuck.recordUnfinished();
    expect(
      h.records.filter((r) => r.kind === "unfinishedCommand")
    ).toMatchObject([{ wallMs: 80_000, ageMs: 10_000, sleptMs: 0 }]);
  });

  it("sleep: sleep partly inside a closed dialog takes off only the part outside it", () => {
    const h = harness();
    h.start("r1");
    h.setTime(h.now() + 5_000);
    h.stuck.suspend();
    h.setTime(h.now() + 20_000);
    h.timeline.mark("r1", "dialogStart");
    h.setTime(h.now() + 20_000);
    h.stuck.resume();
    h.setTime(h.now() + 10_000);
    h.timeline.mark("r1", "dialogEnd");
    h.setTime(h.now() + 5_000);
    h.stuck.recordUnfinished();
    // wall 60 s; dialog 30 s; sleep 40 s, of which 20 s inside the dialog.
    expect(
      h.records.filter((r) => r.kind === "unfinishedCommand")
    ).toMatchObject([{ wallMs: 60_000, ageMs: 10_000, sleptMs: 20_000 }]);
  });

  it("sleep: a command that runs across 33 sleeps keeps every one off its age", () => {
    const h = harness();
    h.start("c1", "repositoryClone");
    // 33 s awake against 33 min asleep: past the old cap of 32 sleeps.
    for (let i = 0; i < 33; i++) {
      h.stuck.suspend();
      h.setTime(h.now() + 60_000);
      h.stuck.resume();
      h.setTime(h.now() + 1_000);
      h.tick();
    }
    expect(stuckLevels(h)).toEqual([]);
    h.stuck.recordUnfinished();
    expect(
      h.records.filter((r) => r.kind === "unfinishedCommand")
    ).toMatchObject([{ ageMs: 33_000, sleptMs: 33 * 60_000 }]);
  });

  it("sleep: a quit before the resume event counts the sleep in progress", () => {
    const h = harness();
    h.start("c1", "repositoryClone");
    h.advance(20_000);
    h.stuck.suspend();
    h.setTime(h.now() + 25 * 60_000);
    h.stuck.recordUnfinished();
    expect(
      h.records.filter((r) => r.kind === "unfinishedCommand")
    ).toMatchObject([{ ageMs: 20_000, sleptMs: 25 * 60_000 }]);
  });
});

describe("events", () => {
  const progress = {
    tag: LoreEventTag.REPOSITORY_STATUS_FILE,
    data: {},
  } as unknown as LoreEvent;

  it("stuck: a read that keeps streaming and one that went silent are told apart", () => {
    const h = harness();
    h.start("streaming", "repositoryStatus");
    h.start("silent", "repositoryStatus");
    h.timeline.mark("streaming", "dispatched");
    h.timeline.mark("silent", "dispatched");
    h.timeline.event("silent", progress);
    for (let i = 0; i < 3; i++) {
      h.timeline.event("streaming", progress);
      h.advance(TICK_MS);
    }
    h.timeline.event("streaming", progress);
    const byCommand = (records: typeof h.records) =>
      records.filter((r): r is StuckCommandRecord => r.kind === "stuckCommand");
    const [streaming, silent] = byCommand(h.records);
    expect(streaming).toMatchObject({ phase: "streaming", eventCount: 3 });
    expect(silent).toMatchObject({ phase: "streaming", eventCount: 1 });
    expect(streaming.sinceLastEventMs).toBe(TICK_MS);
    expect(silent.sinceLastEventMs).toBe(30_000);
  });

  it("stuck: a command with no event yet records eventCount 0 and no sinceLastEventMs", () => {
    const h = harness();
    h.start("r1");
    h.advance(30_000);
    const [record] = h.records.filter(
      (r): r is StuckCommandRecord => r.kind === "stuckCommand"
    );
    expect(record.eventCount).toBe(0);
    expect(record).not.toHaveProperty("sinceLastEventMs");
  });
});
