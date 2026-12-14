// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { createInFlightCommands, defaultTrigger } from "../inFlightCommands";

import type { BeginInfo } from "../inFlightCommands";
import type { InFlightSummary } from "@shared/inFlightCommands";

const REPO = "/repo";

const info = (overrides: Partial<BeginInfo> = {}): BeginInfo => ({
  command: "repositoryStatus",
  repositoryPath: REPO,
  trigger: "background",
  cancellable: true,
  ...overrides,
});

function setup() {
  let clock = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const pushes: InFlightSummary[] = [];
  const tracker = createInFlightCommands({
    now: () => clock,
    schedule: (fn, ms) => {
      const timer = { at: clock + ms, fn, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
      };
    },
    push: (summary) => pushes.push(summary),
  });
  const advance = (ms: number) => {
    const target = clock + ms;
    for (;;) {
      const due = timers
        .filter((timer) => timer.live && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.live = false;
      clock = due.at;
      due.fn();
    }
    clock = target;
  };
  const pending = () => timers.filter((timer) => timer.live).length;
  return { tracker, advance, pushes, pending };
}

describe("createInFlightCommands", () => {
  it("pushes nothing for a command that finishes inside the threshold", () => {
    const { tracker, advance, pushes, pending } = setup();
    tracker.begin("a", info());
    advance(2999);
    tracker.end("a");
    advance(10_000);
    expect(pushes).toEqual([]);
    expect(pending()).toBe(0);
  });

  it("counts the renderer queue wait toward the reveal threshold", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info({ queuedAt: 998_000 }));
    advance(999);
    expect(pushes).toHaveLength(0);
    advance(1);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].commands[0]).toMatchObject({
      commandId: "a",
      startedAt: 998_000,
    });
  });

  it("reveals a queue-aged command on time while an earlier timer is pending", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    tracker.begin("b", info({ queuedAt: 997_500 }));
    advance(499);
    expect(pushes).toHaveLength(0);
    advance(1);
    expect(pushes[0].commands.map((c) => c.commandId)).toEqual(["b"]);
  });

  it.each([
    ["in the future", 1_005_000],
    ["older than an hour", 1_000_000 - 3_600_001],
    ["not finite", Number.NaN],
  ])("ignores a queue start that is %s", (_label, queuedAt) => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info({ queuedAt }));
    advance(2999);
    expect(pushes).toHaveLength(0);
    advance(1);
    expect(pushes[0].commands[0].startedAt).toBe(1_000_000);
  });

  it("schedules nothing while idle", () => {
    const { advance, pushes, pending } = setup();
    advance(60_000);
    expect(pushes).toEqual([]);
    expect(pending()).toBe(0);
  });

  it("pushes at 3 s, then once per second while the command runs", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    advance(2999);
    expect(pushes).toHaveLength(0);
    advance(1);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].commands[0]).toMatchObject({
      commandId: "a",
      command: "repositoryStatus",
      phase: "queued",
      trigger: "background",
      cancellable: true,
    });
    advance(3000);
    expect(pushes).toHaveLength(4);
  });

  it("sends a final empty summary and stops when the last command ends", () => {
    const { tracker, advance, pushes, pending } = setup();
    tracker.begin("a", info());
    advance(3500);
    tracker.end("a");
    expect(pushes.at(-1)).toEqual({ commands: [], backgroundCount: 0 });
    const count = pushes.length;
    advance(10_000);
    expect(pushes).toHaveLength(count);
    expect(pending()).toBe(0);
  });

  it("leaves commands younger than the threshold out of the summary", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("old", info({ command: "branchSwitch", trigger: "user" }));
    advance(2000);
    tracker.begin("young", info());
    advance(1000);
    expect(pushes.at(-1)?.commands.map((c) => c.commandId)).toEqual(["old"]);
    advance(2000);
    expect(pushes.at(-1)?.commands.map((c) => c.commandId)).toEqual([
      "old",
      "young",
    ]);
  });

  it("reports the phase changes of a revealed command", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    tracker.setPhase("a", "working");
    advance(3000);
    expect(pushes.at(-1)?.commands[0].phase).toBe("working");
    tracker.setPhase("a", "showingResults");
    advance(1000);
    expect(pushes.at(-1)?.commands[0].phase).toBe("showingResults");
  });

  it("reports showing results at once, before the command ends", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    tracker.setPhase("a", "working");
    advance(3000);
    const before = pushes.length;
    tracker.setPhase("a", "showingResults");
    expect(pushes.length).toBe(before + 1);
    expect(pushes.at(-1)?.commands[0].phase).toBe("showingResults");
    tracker.end("a");
    expect(pushes.at(-1)?.commands).toEqual([]);
  });

  it("reports a lock wait at once, with the oldest own command as holder", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("holder", info({ command: "branchSwitch", trigger: "user" }));
    tracker.setPhase("holder", "working");
    advance(500);
    tracker.begin("other", info({ command: "branchList" }));
    tracker.setPhase("other", "working");
    advance(500);
    tracker.begin("waiter", info({ command: "repositoryStatus" }));
    const before = pushes.length;
    tracker.setPhase("waiter", "waitingForLock");
    expect(pushes).toHaveLength(before + 1);
    const waiter = pushes
      .at(-1)
      ?.commands.find((c) => c.commandId === "waiter");
    expect(waiter?.phase).toBe("waitingForLock");
    expect(waiter?.lockHolders?.map((h) => h.command)).toEqual([
      "branchSwitch",
      "branchList",
    ]);
    expect(waiter?.lockHolders?.[0].trigger).toBe("user");
  });

  it("names no holder when only other repositories or lock waiters run", () => {
    const { tracker, pushes } = setup();
    tracker.begin("elsewhere", info({ repositoryPath: "/other" }));
    tracker.begin("fellow", info());
    tracker.setPhase("fellow", "waitingForLock");
    tracker.begin("waiter", info());
    tracker.setPhase("waiter", "waitingForLock");
    const waiter = pushes
      .at(-1)
      ?.commands.find((c) => c.commandId === "waiter");
    expect(waiter?.lockHolders).toEqual([]);
  });

  it("does not name a queued command as a holder", () => {
    const { tracker, pushes } = setup();
    tracker.begin("queued", info({ command: "branchList" }));
    tracker.begin("waiter", info());
    tracker.setPhase("waiter", "waitingForLock");
    const waiter = pushes
      .at(-1)
      ?.commands.find((c) => c.commandId === "waiter");
    expect(waiter?.lockHolders).toEqual([]);
  });

  it("pushes again when a lock wait ends, so the holders do not go stale", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("waiter", info());
    advance(3000);
    tracker.setPhase("waiter", "waitingForLock");
    const before = pushes.length;
    tracker.setPhase("waiter", "working");
    expect(pushes).toHaveLength(before + 1);
    expect(pushes.at(-1)?.commands[0].lockHolders).toBeUndefined();
  });

  it("keeps the first entry when a command id is begun twice", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info({ command: "branchSwitch" }));
    advance(1000);
    tracker.begin("a", info({ command: "repositoryStatus" }));
    advance(2000);
    expect(pushes.at(-1)?.commands).toHaveLength(1);
    expect(pushes.at(-1)?.commands[0].command).toBe("branchSwitch");
  });

  it("counts background commands under the reveal threshold", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    advance(3000);
    tracker.begin("b", info());
    tracker.begin("c", info({ command: "branchSwitch", trigger: "user" }));
    advance(1000);
    expect(pushes.at(-1)?.commands.map((c) => c.commandId)).toEqual(["a"]);
    expect(pushes.at(-1)?.backgroundCount).toBe(2);
  });

  it("keeps the background count up while an overlapping command is under the threshold", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    advance(3000);
    tracker.begin("b", info());
    advance(500);
    tracker.end("a");
    advance(500);
    expect(pushes.at(-1)).toEqual({ commands: [], backgroundCount: 1 });
  });

  it("pushes the background drain even when nothing was revealed", () => {
    const { tracker, advance, pushes } = setup();
    tracker.begin("a", info());
    advance(3000);
    tracker.begin("b", info());
    tracker.begin("c", info({ command: "branchSwitch", trigger: "user" }));
    advance(500);
    tracker.end("a");
    advance(500);
    const before = pushes.length;
    tracker.end("b");
    expect(pushes).toHaveLength(before + 1);
    expect(pushes.at(-1)).toEqual({ commands: [], backgroundCount: 0 });
    tracker.end("c");
    expect(pushes).toHaveLength(before + 1);
  });

  it("ignores phases and ends for unknown commands", () => {
    const { tracker, pushes } = setup();
    tracker.setPhase("ghost", "waitingForLock");
    tracker.end("ghost");
    expect(pushes).toEqual([]);
  });
});

describe("defaultTrigger", () => {
  it("honours an explicit trigger", () => {
    expect(defaultTrigger("repositoryStatus", "user")).toBe("user");
    expect(defaultTrigger("branchSwitch", "background")).toBe("background");
  });

  it("treats the app's own reads as background and the rest as user", () => {
    expect(defaultTrigger("repositoryStatus", undefined)).toBe("background");
    expect(defaultTrigger("branchSwitch", undefined)).toBe("user");
    expect(defaultTrigger("branchSwitch", "bogus")).toBe("user");
    expect(defaultTrigger("toString", undefined)).toBe("user");
  });

  it("treats the app's display lookups as background", () => {
    for (const command of [
      "authUserInfo",
      "authLocalUserInfo",
      "branchInfo",
      "branchMetadataGet",
      "revisionInfo",
    ]) {
      expect(defaultTrigger(command, undefined)).toBe("background");
    }
  });

  it("treats the repository config read and watcher dirty marks as background", () => {
    expect(defaultTrigger("repositoryConfigGet", undefined)).toBe("background");
    expect(defaultTrigger("fileDirty", undefined)).toBe("background");
  });
});
