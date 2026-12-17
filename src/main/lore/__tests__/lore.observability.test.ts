// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { lore } from "@lore-vcs/sdk";
import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { ipcEvent } from "@shared/ipcEvents";
import log from "electron-log";

import { createCommandTimeline } from "../../observability/commandTimeline";
import { createHandleRegistry } from "../../observability/handleRegistry";
import { broadCastEventToViews } from "../../utils/broadcastEventToViews";
import { initLoreIPC } from "../lore";

import type {
  CommandRecord,
  RevisionHistoryBurstRecord,
} from "../../observability/types";
import type { InvokeArguments, LoreInvokeResult } from "@shared/invoke";
import type { IpcMainInvokeEvent } from "electron";

vi.mock("@lore-vcs/sdk", () => ({
  lore: { logConfigure: vi.fn(), shutdown: vi.fn() },
}));

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/logs" },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../utils/broadcastEventToViews", () => ({
  broadCastEventToViews: vi.fn(),
}));

const { runInWorkerMock, cancelMock } = vi.hoisted(() => ({
  runInWorkerMock: vi.fn(),
  cancelMock: vi.fn(),
}));

vi.mock("../loreWorkerManager", () => ({
  runInWorker: runInWorkerMock,
  cancel: cancelMock,
  recycleWorkers: vi.fn(),
  shutdownLoreWorker: vi.fn(),
  warmupLoreWorker: vi.fn(),
}));

vi.mock("../../fs/cloneTargets", () => ({
  beginCloneAttempt: vi.fn(),
  endCloneAttempt: vi.fn(),
  scopedCloneOwner: vi.fn((_senderId: number, owner: string) => owner),
}));

const { claimConfirmedTargetMock, claimParentCapabilityMock } = vi.hoisted(
  () => ({
    claimConfirmedTargetMock: vi.fn(() => true),
    claimParentCapabilityMock: vi.fn(() => true),
  })
);

vi.mock("../../fs/repositoryRegistry", () => ({
  admitAfterLoreSuccess: vi.fn(),
  claimConfirmedTarget: claimConfirmedTargetMock,
  claimParentCapability: claimParentCapabilityMock,
}));

vi.mock("../viewFile", () => ({
  writeViewFile: vi.fn(),
  cleanupViewFile: vi.fn(),
}));

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const loadedRoot = mkdtempSync(path.join(tmpdir(), "lore-observe-root-"));
mkdirSync(path.join(loadedRoot, ".lore"), { recursive: true });

afterAll(() => {
  rmSync(loadedRoot, { recursive: true, force: true });
});

type Handler = (
  event: IpcMainInvokeEvent,
  args: InvokeArguments
) => Promise<LoreInvokeResult>;

let nextViewId = 1;
const makeSender = () => ({
  id: nextViewId++,
  isDestroyed: () => false,
  send: vi.fn(),
});
const makeIpcEvent = (sender = makeSender()) =>
  ({ sender }) as unknown as IpcMainInvokeEvent;

function makeArgs(overrides: Partial<InvokeArguments> = {}): InvokeArguments {
  return {
    commandId: "cmd-1",
    loreLibCall: "branchInfo" as InvokeArguments["loreLibCall"],
    loreLibArgs: {},
    repositoryPath: loadedRoot,
    ...overrides,
  };
}

function streams(events: Array<{ tag: number; data: unknown }>) {
  return vi.fn().mockReturnValue({
    asyncIter: async function* () {
      yield* events;
    },
  });
}

// One clock for main's marks (performance) and the timeline's, advanced by hand.
let clock = 0;
let records: Array<CommandRecord | RevisionHistoryBurstRecord>;
let scheduled: Array<() => void>;
let handles: ReturnType<typeof createHandleRegistry>;
let timeline: ReturnType<typeof createCommandTimeline>;
let ipcMain: { handle: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };

type FakeOperations = {
  owns: ReturnType<typeof vi.fn>;
  addCommand: ReturnType<typeof vi.fn>;
  recordIdFor: ReturnType<typeof vi.fn>;
};

function mount(
  confirm?: (target: string) => Promise<boolean>,
  operations?: FakeOperations
): Handler {
  ipcMain = { handle: vi.fn(), on: vi.fn() };
  initLoreIPC(
    ipcMain as unknown as Electron.IpcMain,
    () => [],
    () => loadedRoot,
    undefined,
    undefined,
    undefined,
    confirm,
    { timeline, handles, ...(operations ? { operations } : {}) }
  );
  return ipcMain.handle.mock.calls[0][1] as Handler;
}

const epoch = () => performance.timeOrigin + clock;
const commandRecords = () =>
  records.filter((r): r is CommandRecord => r.kind === "command");
const runScheduled = () => {
  const pending = scheduled;
  scheduled = [];
  for (const fn of pending) fn();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(broadCastEventToViews).mockReturnValue(vi.fn());
  clock = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  records = [];
  scheduled = [];
  handles = createHandleRegistry();
  timeline = createCommandTimeline({
    emit: (r) => records.push(r),
    now: () => performance.timeOrigin + performance.now(),
    nowIso: () => "2026-11-24T00:00:00.000Z",
    context: () => ({ viewScope: "full", sharedStore: "no" }),
    sharedStorePathOf: () => undefined,
    handles,
    schedule: (fn) => {
      scheduled.push(fn);
      return () => {
        scheduled = scheduled.filter((f) => f !== fn);
      };
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("one record per command", () => {
  it("emits one record for an in-process command once the renderer handled it", async () => {
    vi.mocked(lore).branchInfo = vi.fn().mockReturnValue({
      asyncIter: async function* () {
        clock += 5;
        yield { tag: LoreEventTag.LOG, data: { level: 0, message: "x" } };
        clock += 5;
        yield { tag: LoreEventTag.COMPLETE, data: { status: 0 } };
      },
    });

    await mount()(makeIpcEvent(), makeArgs());
    expect(commandRecords()).toHaveLength(0);
    timeline.handled("cmd-1", epoch() + 3);

    const [record] = commandRecords();
    expect(commandRecords()).toHaveLength(1);
    expect(record).toMatchObject({
      commandId: expect.any(String),
      command: "branchInfo",
      lane: "in-process",
      status: 0,
      cancelled: false,
    });
    expect(record.commandId).toMatch(UUID_V4);
    expect(record.errorCode).toBeUndefined();
    for (const mark of [
      "received",
      "dispatched",
      "firstEvent",
      "completed",
      "delivered",
      "handled",
    ] as const) {
      expect(record.marks[mark]).toEqual(expect.any(Number));
    }
    expect(record.marks.firstEvent).toBe(performance.timeOrigin + 1005);
    expect(record.marks.completed).toBe(performance.timeOrigin + 1010);
  });

  it("emits one record for a worker command after the handled timeout", async () => {
    runInWorkerMock.mockImplementation(
      async (_args: InvokeArguments, onEvent: (e: unknown) => void) => {
        clock += 7;
        onEvent({
          tag: LoreEventTag.COMPLETE,
          data: {
            status: 2,
            error: {
              errorCode: LoreErrorCode.ADDRESS_NOT_FOUND,
              message: "gone",
            },
          },
        });
        return { status: 2, errorMessage: "gone" };
      }
    );

    const result = await mount()(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "branchList" as InvokeArguments["loreLibCall"] })
    );
    expect(result).toEqual({ status: 2, errorMessage: "gone" });
    expect(commandRecords()).toHaveLength(0);
    runScheduled();

    expect(commandRecords()).toHaveLength(1);
    const [record] = commandRecords();
    expect(record).toMatchObject({
      command: "branchList",
      lane: "shared-worker",
      status: 2,
      errorCode: "ADDRESS_NOT_FOUND",
      cancelled: false,
    });
    for (const mark of [
      "received",
      "dispatched",
      "firstEvent",
      "completed",
      "delivered",
    ] as const) {
      expect(record.marks[mark]).toEqual(expect.any(Number));
    }
  });

  it("records a cancelled worker command as cancelled", async () => {
    runInWorkerMock.mockResolvedValue({ status: 1, cancelled: true });

    await mount()(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "branchList" as InvokeArguments["loreLibCall"] })
    );
    runScheduled();

    expect(commandRecords()).toHaveLength(1);
    expect(commandRecords()[0]).toMatchObject({ status: 1, cancelled: true });
  });

  it("does not change the command's result or events when the recorder throws", async () => {
    const sender = makeSender();
    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = streams(events);
    timeline.event = () => {
      throw new Error("recorder fault");
    };
    timeline.end = () => {
      throw new Error("recorder fault");
    };

    const result = await mount()(makeIpcEvent(sender), makeArgs());

    expect(result).toEqual({ status: 0, errorMessage: undefined });
    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
    });
  });
});

describe("correlation", () => {
  it("passes one UUID v4 to the in-process SDK call, the record and main.log", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);

    await mount()(
      makeIpcEvent(),
      makeArgs({
        loreGlobalArgs: {
          correlationId: "renderer-forged-id",
        } as unknown as InvokeArguments["loreGlobalArgs"],
      })
    );
    timeline.handled("cmd-1", epoch());

    const globals = vi.mocked(lore).branchInfo.mock.calls[0][0] as {
      correlationId?: string;
    };
    expect(globals.correlationId).toMatch(UUID_V4);
    const [record] = commandRecords();
    expect(record.correlationId).toBe(globals.correlationId);
    expect(log.info).toHaveBeenCalledWith(
      `Invoke into Lore (branchInfo) cmd-1 [${globals.correlationId}]`
    );
  });

  it("hands the worker the same id as the record", async () => {
    runInWorkerMock.mockResolvedValue({ status: 0 });

    await mount()(
      makeIpcEvent(),
      makeArgs({ loreLibCall: "branchList" as InvokeArguments["loreLibCall"] })
    );
    runScheduled();

    const correlationId = runInWorkerMock.mock.calls[0][2] as string;
    expect(correlationId).toMatch(UUID_V4);
    expect(commandRecords()[0].correlationId).toBe(correlationId);
  });

  it("mints a fresh id per command", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const handler = mount();

    await handler(makeIpcEvent(), makeArgs({ commandId: "cmd-a" }));
    await handler(makeIpcEvent(), makeArgs({ commandId: "cmd-b" }));

    const [a, b] = vi
      .mocked(lore)
      .branchInfo.mock.calls.map(
        ([globals]) => (globals as { correlationId: string }).correlationId
      );
    expect(a).not.toBe(b);
  });

  it("carries the id on the command's error lines", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
    ]);

    await mount()(makeIpcEvent(), makeArgs());

    const { correlationId } = vi.mocked(lore).branchInfo.mock.calls[0][0] as {
      correlationId: string;
    };
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining(`correlationId=${correlationId}`)
    );
  });
});

describe("clone dialog", () => {
  it("records the dialog and keeps it out of policyMs", async () => {
    claimParentCapabilityMock.mockReturnValueOnce(false);
    // Policy work after the dialog, so policyMs has something of its own.
    claimConfirmedTargetMock.mockImplementationOnce(() => {
      clock += 20;
      return true;
    });
    runInWorkerMock.mockResolvedValue({ status: 0 });
    const confirm = vi.fn(async () => {
      clock += 500;
      return true;
    });

    await mount(confirm)(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
        repositoryPath: "/clones/repo",
      })
    );
    runScheduled();

    const [record] = commandRecords();
    expect(confirm).toHaveBeenCalledOnce();
    expect(record.lane).toBe("dedicated-worker");
    expect(record.phases.dialogMs).toBe(500);
    expect(record.phases.policyMs).toBe(20);
  });

  it("records no dialog when no capability was missing", async () => {
    runInWorkerMock.mockResolvedValue({ status: 0 });

    await mount(vi.fn(async () => true))(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
        repositoryPath: "/clones/repo",
      })
    );
    runScheduled();

    expect(commandRecords()[0].phases.dialogMs).toBeUndefined();
  });
});

describe("refused", () => {
  it("records a policy refusal after the claim as refused", async () => {
    await expect(
      mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "fileStage" as InvokeArguments["loreLibCall"],
          repositoryPath: path.join(tmpdir(), "not-the-loaded-one"),
          loreLibArgs: { paths: ["a.txt"] },
        })
      )
    ).rejects.toThrow();

    expect(commandRecords()).toHaveLength(1);
    expect(commandRecords()[0]).toMatchObject({
      command: "fileStage",
      refused: true,
      status: 1,
    });
  });

  it("records a clone target the user declined as refused", async () => {
    claimParentCapabilityMock.mockReturnValueOnce(false);

    const result = await mount(vi.fn(async () => false))(
      makeIpcEvent(),
      makeArgs({
        loreLibCall: "repositoryClone" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryUrl: "lores://host/org/repo" },
        repositoryPath: "/clones/repo",
      })
    );

    expect(result.status).toBe(1);
    expect(commandRecords()).toHaveLength(1);
    expect(commandRecords()[0].refused).toBe(true);
  });

  it("records nothing for a name the allowlist refuses", async () => {
    await expect(
      mount()(
        makeIpcEvent(),
        makeArgs({
          loreLibCall: "notACommand" as InvokeArguments["loreLibCall"],
        })
      )
    ).rejects.toThrow("Invalid lore method");

    expect(records).toHaveLength(0);
    expect(timeline.inFlightCount()).toBe(0);
  });
});

describe("handles and cancel", () => {
  it("adds a store handle on STORAGE_OPENED and removes it after a successful storageClose", async () => {
    vi.mocked(lore).storageOpen = streams([
      { tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 7 } },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    vi.mocked(lore).storageClose = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const handler = mount();
    const owner = makeIpcEvent();

    await handler(
      owner,
      makeArgs({
        commandId: "open-1",
        loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryPath: loadedRoot },
      })
    );
    expect(handles.list(loadedRoot)).toEqual([
      expect.objectContaining({
        handleId: 7,
        kind: "store",
        command: "storageOpen",
        lane: "in-process",
      }),
    ]);

    await handler(
      owner,
      makeArgs({
        commandId: "close-1",
        loreLibCall: "storageClose" as InvokeArguments["loreLibCall"],
        loreLibArgs: { handle: { handleId: 7 } },
      })
    );
    expect(handles.list(loadedRoot)).toEqual([]);
  });

  it("drops a handle from the registry when teardown closes it", async () => {
    vi.mocked(lore).storageOpen = streams([
      { tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 12 } },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const close = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    vi.mocked(lore).storageClose = close;
    const listeners: Record<string, () => void> = {};
    const sender = {
      ...makeSender(),
      once: (e: string, l: () => void) => void (listeners[e] = l),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };

    await mount()(
      makeIpcEvent(sender),
      makeArgs({
        commandId: "open-12",
        loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryPath: loadedRoot },
      })
    );
    expect(handles.list(loadedRoot)).toHaveLength(1);

    listeners["did-navigate"]();

    await vi.waitFor(() => expect(handles.list(loadedRoot)).toEqual([]));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps a handle in the registry when the teardown close fails", async () => {
    vi.mocked(lore).storageOpen = streams([
      { tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 13 } },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const close = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
    ]);
    vi.mocked(lore).storageClose = close;
    const listeners: Record<string, () => void> = {};
    const sender = {
      ...makeSender(),
      once: (e: string, l: () => void) => void (listeners[e] = l),
      on: (e: string, l: () => void) => void (listeners[e] = l),
    };

    await mount()(
      makeIpcEvent(sender),
      makeArgs({
        commandId: "open-13",
        loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryPath: loadedRoot },
      })
    );
    listeners["did-navigate"]();

    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(handles.list(loadedRoot)).toHaveLength(1);
  });

  it("keeps the handle when storageClose fails", async () => {
    vi.mocked(lore).storageOpen = streams([
      { tag: LoreEventTag.STORAGE_OPENED, data: { handleId: 9 } },
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    vi.mocked(lore).storageClose = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 1 } },
    ]);
    const handler = mount();
    const owner = makeIpcEvent();
    await handler(
      owner,
      makeArgs({
        commandId: "open-9",
        loreLibCall: "storageOpen" as InvokeArguments["loreLibCall"],
        loreLibArgs: { repositoryPath: loadedRoot },
      })
    );

    await handler(
      owner,
      makeArgs({
        loreLibCall: "storageClose" as InvokeArguments["loreLibCall"],
        loreLibArgs: { handle: { handleId: 9 } },
      })
    );

    expect(handles.list(loadedRoot)).toHaveLength(1);
  });

  it("tells the timeline about a cancel from the command's caller", async () => {
    let finish: (r: LoreInvokeResult) => void = () => {};
    runInWorkerMock.mockReturnValueOnce(
      new Promise<LoreInvokeResult>((resolve) => (finish = resolve))
    );
    const cancelRequested = vi.spyOn(timeline, "cancelRequested");
    const sender = makeSender();
    const handler = mount();

    const done = handler(
      makeIpcEvent(sender),
      makeArgs({
        commandId: "cmd-42",
        loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
      })
    );
    await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalled());
    const [channel, listener] = ipcMain.on.mock.calls[0];
    expect(channel).toBe(ipcEvent.LORE_INVOKE_CANCEL);
    listener({ sender: makeSender() }, "cmd-42");
    expect(cancelRequested).not.toHaveBeenCalled();
    listener({ sender }, "cmd-42");

    expect(cancelRequested).toHaveBeenCalledWith("cmd-42");
    expect(cancelMock).toHaveBeenCalledWith("cmd-42", undefined);
    finish({ status: 0 });
    await done;
  });

  it("emits one cancelled record when the worker reports the caller's cancel", async () => {
    let finish: (r: LoreInvokeResult) => void = () => {};
    runInWorkerMock.mockReturnValueOnce(
      new Promise<LoreInvokeResult>((resolve) => (finish = resolve))
    );
    const sender = makeSender();
    const handler = mount();

    const done = handler(
      makeIpcEvent(sender),
      makeArgs({
        commandId: "cmd-cancel_1",
        loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
      })
    );
    await vi.waitFor(() => expect(runInWorkerMock).toHaveBeenCalled());
    const [, listener] = ipcMain.on.mock.calls[0];
    listener({ sender }, "cmd-cancel_1");
    expect(cancelMock).toHaveBeenCalledWith("cmd-cancel_1", undefined);
    finish({ status: 1, cancelled: true });

    expect(await done).toEqual({
      status: 1,
      errorMessage: undefined,
      cancelled: true,
    });
    runScheduled();

    const correlationId = runInWorkerMock.mock.calls[0][2] as string;
    expect(correlationId).toMatch(UUID_V4);
    expect(commandRecords()).toHaveLength(1);
    expect(commandRecords()[0]).toMatchObject({
      commandId: expect.any(String),
      command: "branchList",
      lane: "shared-worker",
      status: 1,
      cancelled: true,
      correlationId,
    });
    expect(commandRecords()[0].commandId).toMatch(UUID_V4);
    expect(timeline.inFlightCount()).toBe(0);
  });
});

describe("worker rejection", () => {
  it("resolves with status 1 and emits one failed record when runInWorker rejects", async () => {
    runInWorkerMock.mockRejectedValueOnce(new Error("worker crashed"));

    const result = await mount()(
      makeIpcEvent(),
      makeArgs({
        commandId: "cmd-reject",
        loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
      })
    );

    // lore.ts catches the throw, logs it and reports the default failure status.
    expect(result).toEqual({
      status: 1,
      errorMessage: "branchList failed with no further detail (status 1)",
    });
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining("worker crashed")
    );
    runScheduled();

    expect(commandRecords()).toHaveLength(1);
    const [record] = commandRecords();
    expect(record).toMatchObject({
      commandId: expect.any(String),
      command: "branchList",
      lane: "shared-worker",
      cancelled: false,
    });
    expect(record.commandId).toMatch(UUID_V4);
    expect(record.status).not.toBe(0);
    expect(timeline.inFlightCount()).toBe(0);
  });
});

describe("refused before claim", () => {
  it("starts nothing on the timeline for a disallowed loreLibCall", async () => {
    const start = vi.spyOn(timeline, "start");

    await expect(
      mount()(
        makeIpcEvent(),
        makeArgs({
          commandId: "cmd-disallowed",
          loreLibCall: "notACommand" as InvokeArguments["loreLibCall"],
        })
      )
    ).rejects.toThrow("Invalid lore method");
    runScheduled();

    expect(start).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
    expect(timeline.inFlightCount()).toBe(0);
  });

  it("starts nothing on the timeline for a non-string commandId", async () => {
    const start = vi.spyOn(timeline, "start");

    await expect(
      mount()(
        makeIpcEvent(),
        makeArgs({
          commandId: 42 as unknown as InvokeArguments["commandId"],
        })
      )
    ).rejects.toThrow("Invalid lore command id");
    runScheduled();

    expect(start).not.toHaveBeenCalled();
    expect(records).toHaveLength(0);
    expect(timeline.inFlightCount()).toBe(0);
  });
});

describe("operation id", () => {
  // OP is the renderer's key; MINTED the id main issued for it.
  const OP = "op_1-abc";
  const MINTED = "3f2b8c1e-9a4d-4e7f-8b6a-1c2d3e4f5a6b";

  function fakeOperations(senderId: number): FakeOperations {
    const mine = (sender: number | string, key: string) =>
      sender === senderId && key === OP;
    return {
      owns: vi.fn(mine),
      addCommand: vi.fn(),
      recordIdFor: vi.fn((sender: number | string, key: string) =>
        mine(sender, key) ? MINTED : undefined
      ),
    };
  }

  const broadcastArgs = () => {
    const broadcast = vi.mocked(broadCastEventToViews).mock.results[0]
      .value as ReturnType<typeof vi.fn>;
    return broadcast.mock.calls.map(([, args]) => args as InvokeArguments);
  };

  it("records an owned id and adds the command to the operation once", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const sender = makeSender();
    const operations = fakeOperations(sender.id);

    await mount(undefined, operations)(
      makeIpcEvent(sender),
      makeArgs({ operationId: OP })
    );
    timeline.handled("cmd-1", epoch());

    expect(commandRecords()[0].operationId).toBe(MINTED);
    expect(JSON.stringify(records)).not.toContain(OP);
    expect(operations.owns).toHaveBeenCalledWith(sender.id, OP);
    expect(operations.recordIdFor).toHaveBeenCalledWith(sender.id, OP);
    expect(operations.addCommand).toHaveBeenCalledTimes(1);
    const [linkedSender, linkedKey, linked] =
      operations.addCommand.mock.calls[0];
    expect(linkedSender).toBe(sender.id);
    expect(linkedKey).toBe(OP);
    expect(linked).toMatch(UUID_V4);
    expect(linked).not.toBe("cmd-1");
    expect(linked).toBe(commandRecords()[0].commandId);
    expect(timeline.recordIdFor(sender.id, "cmd-1")).toBe(linked);
  });

  it("links nothing when the timeline dedupes the start", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const sender = makeSender();
    const operations = fakeOperations(sender.id);
    const handler = mount(undefined, operations);

    // The first entry still waits for handled, so the second start dedupes.
    await handler(makeIpcEvent(sender), makeArgs({ operationId: OP }));
    await handler(makeIpcEvent(sender), makeArgs({ operationId: OP }));

    expect(operations.addCommand).toHaveBeenCalledTimes(1);
    expect(operations.addCommand.mock.calls[0][2]).toMatch(UUID_V4);
  });

  it("links nothing when the owned key has no minted id", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const operations = {
      owns: vi.fn(() => true),
      addCommand: vi.fn(),
      recordIdFor: vi.fn(() => undefined),
    };

    await mount(undefined, operations)(
      makeIpcEvent(),
      makeArgs({ operationId: OP })
    );
    timeline.handled("cmd-1", epoch());

    expect(commandRecords()[0].operationId).toBeNull();
    expect(operations.addCommand).not.toHaveBeenCalled();
  });

  it("drops an id the sender does not own", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const operations = fakeOperations(-1);

    await mount(undefined, operations)(
      makeIpcEvent(),
      makeArgs({ operationId: OP })
    );
    timeline.handled("cmd-1", epoch());

    expect(commandRecords()[0].operationId).toBeNull();
    expect(operations.addCommand).not.toHaveBeenCalled();
    expect(operations.recordIdFor).not.toHaveBeenCalled();
  });

  it.each([
    ["too long", "a".repeat(65)],
    ["not opaque", "op 1"],
    ["empty", ""],
    ["not a string", 42],
  ])("drops a malformed id (%s)", async (_label, malformed) => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const operations = {
      owns: vi.fn(() => true),
      addCommand: vi.fn(),
      recordIdFor: vi.fn(() => MINTED),
    };

    await mount(undefined, operations)(
      makeIpcEvent(),
      makeArgs({ operationId: malformed as string })
    );
    timeline.handled("cmd-1", epoch());

    expect(commandRecords()[0].operationId).toBeNull();
    expect(operations.owns).not.toHaveBeenCalled();
    expect(operations.addCommand).not.toHaveBeenCalled();
  });

  it("never passes the id to the SDK or the broadcast", async () => {
    vi.mocked(lore).branchInfo = streams([
      { tag: LoreEventTag.COMPLETE, data: { status: 0 } },
    ]);
    const sender = makeSender();

    await mount(undefined, fakeOperations(sender.id))(
      makeIpcEvent(sender),
      makeArgs({ operationId: OP })
    );

    const [globals, libArgs] = vi.mocked(lore).branchInfo.mock.calls[0];
    expect(globals).not.toHaveProperty("operationId");
    expect(libArgs).not.toHaveProperty("operationId");
    expect(broadcastArgs()).toHaveLength(2);
    for (const args of broadcastArgs()) {
      expect(args).not.toHaveProperty("operationId");
    }
  });

  it("never passes the id to the worker", async () => {
    runInWorkerMock.mockResolvedValue({ status: 0 });
    const sender = makeSender();
    const operations = fakeOperations(sender.id);

    await mount(undefined, operations)(
      makeIpcEvent(sender),
      makeArgs({
        loreLibCall: "branchList" as InvokeArguments["loreLibCall"],
        operationId: OP,
      })
    );
    runScheduled();

    const posted = runInWorkerMock.mock.calls[0][0] as InvokeArguments;
    expect(posted).not.toHaveProperty("operationId");
    expect(posted.loreLibArgs).not.toHaveProperty("operationId");
    expect(commandRecords()[0].operationId).toBe(MINTED);
    expect(operations.addCommand).toHaveBeenCalledTimes(1);
  });

  it("records null and runs unchanged with no operations registry", async () => {
    const events = [{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }];
    vi.mocked(lore).branchInfo = streams(events);
    const sender = makeSender();

    const result = await mount()(
      makeIpcEvent(sender),
      makeArgs({ operationId: OP })
    );
    timeline.handled("cmd-1", epoch());

    expect(result).toEqual({ status: 0, errorMessage: undefined });
    expect(sender.send).toHaveBeenCalledWith(ipcEvent.LORE_EVENT, {
      commandId: "cmd-1",
      events,
    });
    expect(commandRecords()[0].operationId).toBeNull();
    expect(vi.mocked(lore).branchInfo.mock.calls[0][0]).not.toHaveProperty(
      "operationId"
    );
  });
});
