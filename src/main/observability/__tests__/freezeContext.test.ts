// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import { createCommandTimeline } from "../commandTimeline";
import { createHandleRegistry } from "../handleRegistry";
import { createOperationRegistry } from "../operations";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

const ROOT = "/work/secret-repo";

function log(message: string, level = LoreLogLevel.INFO): LoreEvent {
  return {
    tag: LoreEventTag.LOG,
    data: {
      level,
      category: 0,
      timestamp: 0,
      location: "lore_base::fs::lock",
      message,
    },
  } as unknown as LoreEvent;
}

function harness() {
  let t = 1000;
  const deps = {
    now: () => t,
    nowIso: () => "2026-12-10T00:00:00.000Z",
    context: () => ({
      viewScope: "unknown" as const,
      sharedStore: "unknown" as const,
    }),
    schedule: () => () => {},
  };
  const timeline = createCommandTimeline({
    ...deps,
    emit: () => {},
    sharedStorePathOf: () => undefined,
    handles: createHandleRegistry(),
  });
  const operations = createOperationRegistry({ ...deps, emit: () => {} });
  const start = (commandId: string, command = "branchList") =>
    timeline.start(commandId, {
      command,
      lane: "shared-worker",
      correlationId: `corr-${commandId}`,
      repositoryRoot: ROOT,
      receivedAt: t,
    });
  return {
    timeline,
    operations,
    start,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("commands in flight", () => {
  it("dod1: derives queued, waiting and streaming phases with their ages", () => {
    const h = harness();
    h.start("queued", "fileStatus");
    h.advance(100);
    h.start("lockWaiter", "revisionSync");
    h.timeline.mark("lockWaiter", "dispatched");
    h.timeline.event(
      "lockWaiter",
      log(
        `Still waiting for lock "${ROOT}/.lore/lock" held by another process after 5 seconds`,
        LoreLogLevel.WARN
      )
    );
    h.advance(100);
    h.start("streaming", "branchList");
    h.timeline.mark("streaming", "dispatched");
    h.timeline.event("streaming", log("progress"));
    h.advance(50);

    // A lock-wait log is an event, so the lock waiter counts as streaming;
    // a dispatched command with no event yet is waiting.
    h.start("silent", "fileLog");
    h.timeline.mark("silent", "dispatched");

    expect(h.timeline.inFlightSnapshot()).toEqual({
      total: 4,
      commands: [
        {
          command: "fileStatus",
          lane: "shared-worker",
          phase: "queued",
          ageMs: 250,
          lockWaitWarned: false,
        },
        {
          command: "revisionSync",
          lane: "shared-worker",
          phase: "streaming",
          ageMs: 150,
          lockWaitWarned: true,
        },
        {
          command: "branchList",
          lane: "shared-worker",
          phase: "streaming",
          ageMs: 50,
          lockWaitWarned: false,
        },
        {
          command: "fileLog",
          lane: "shared-worker",
          phase: "waiting",
          ageMs: 0,
          lockWaitWarned: false,
        },
      ],
    });
  });

  it("dod1: leaves out commands that have ended but await their handled mark", () => {
    const h = harness();
    h.start("done");
    h.timeline.end("done", { status: 0, cancelled: false });
    h.start("running");
    expect(h.timeline.inFlightSnapshot().total).toBe(1);
  });

  it("dod1: caps at 10, oldest first, and still counts every command", () => {
    const h = harness();
    for (let i = 0; i < 13; i++) {
      h.start(`c${i}`, i < 10 ? "branchList" : "fileStatus");
      h.advance(10);
    }
    const snap = h.timeline.inFlightSnapshot();
    expect(snap.total).toBe(13);
    expect(snap.commands).toHaveLength(10);
    expect(snap.commands.map((c) => c.ageMs)).toEqual([
      130, 120, 110, 100, 90, 80, 70, 60, 50, 40,
    ]);
    expect(snap.commands.every((c) => c.command === "branchList")).toBe(true);
  });

  it("dod1: carries no repository path and no command id", () => {
    const h = harness();
    const recordId = h.start("renderer-chosen-id");
    h.timeline.mark("renderer-chosen-id", "dispatched");
    const text = JSON.stringify(h.timeline.inFlightSnapshot());
    expect(text).not.toContain(ROOT);
    expect(text).not.toContain("secret-repo");
    expect(text).not.toContain("renderer-chosen-id");
    expect(text).not.toContain(String(recordId));
    expect(text).not.toContain("corr-");
  });
});

describe("open operations", () => {
  const open = (h: ReturnType<typeof harness>, key: string, sender = 1) =>
    h.operations.open(sender, {
      key,
      kind: "selectFile",
      trigger: "user",
      repositoryRoot: ROOT,
    });

  it("dod1: lists kind, trigger and age, oldest first", () => {
    const h = harness();
    h.operations.open(1, {
      key: "opKeyAAAAAAAAAAAA",
      kind: "switchBranch",
      trigger: "user",
    });
    h.advance(40);
    h.operations.open(2, {
      key: "opKeyBBBBBBBBBBBB",
      kind: "expandFolder",
      trigger: "fsChange",
    });
    h.advance(10);
    expect(h.operations.openSnapshot()).toEqual({
      total: 2,
      operations: [
        { operationKind: "switchBranch", trigger: "user", ageMs: 50 },
        { operationKind: "expandFolder", trigger: "fsChange", ageMs: 10 },
      ],
    });
  });

  it("dod1: drops a settled operation from the snapshot", () => {
    const h = harness();
    open(h, "opKeySettled00000");
    open(h, "opKeyStillOpen000");
    h.advance(5);
    h.operations.settle(1, "opKeySettled00000", "ok");
    expect(h.operations.openSnapshot()).toEqual({
      total: 1,
      operations: [{ operationKind: "selectFile", trigger: "user", ageMs: 5 }],
    });
  });

  it("dod1: caps at 10 and still counts every operation", () => {
    const h = harness();
    for (let i = 0; i < 12; i++) {
      expect(open(h, `opKey${String(i).padStart(12, "0")}`)).toBe(true);
      h.advance(1);
    }
    const snap = h.operations.openSnapshot();
    expect(snap.total).toBe(12);
    expect(snap.operations).toHaveLength(10);
    expect(snap.operations[0].ageMs).toBe(12);
  });

  it("dod1: carries no repository path, key or operation id", () => {
    const h = harness();
    open(h, "opKeySecretKey000");
    const id = h.operations.recordIdFor(1, "opKeySecretKey000");
    const text = JSON.stringify(h.operations.openSnapshot());
    expect(text).not.toContain("secret-repo");
    expect(text).not.toContain("opKeySecretKey000");
    expect(text).not.toContain(String(id));
  });
});
