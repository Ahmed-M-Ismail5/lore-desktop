// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ipcEvent } from "@shared/ipcEvents";
import { app, BrowserWindow, powerMonitor } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  loadConsentState,
  saveConsentChoice,
} from "../../database/consentStore";
import { setStateSaveObserver } from "../../database/database";
import { setWorkerLifecycleObserver } from "../../lore/loreWorkerManager";
import { setWindowKind } from "../windowKinds";
import { createObservabilityRuntime } from "../wiring";

import type * as ConsentStoreModule from "../../database/consentStore";
import type * as JournalModule from "../journal";
import type * as ProcessGoneModule from "../processGone";
import type * as StuckCommandsModule from "../stuckCommands";
import type { ObservabilityConsentState } from "@shared/observability";

const fake = vi.hoisted(() => ({
  provider: {
    capabilities: { remote: true, crashUpload: false },
    startSession: () => undefined,
    endSession: () => undefined,
    event: () => undefined,
    metric: () => undefined,
    reportError: () => undefined,
    record: (_r: unknown): void => undefined,
    crashReporterOptions: () => undefined,
    setEnabled: (_enabled: boolean): void => undefined,
    flush: (): Promise<void> => Promise.resolve(),
    shutdown: (_ms: number): Promise<void> => Promise.resolve(),
  },
}));

vi.mock("../installedProvider", () => ({ installedProvider: fake.provider }));

const journalHooks = vi.hoisted(() => ({
  onClose: undefined as (() => void) | undefined,
}));

// Pass-through, so a test can look at the disk while the journal closes.
vi.mock("../journal", async (importActual) => {
  const actual = await importActual<typeof JournalModule>();
  return {
    ...actual,
    createJournal: (...args: Parameters<typeof actual.createJournal>) => {
      const journal = actual.createJournal(...args);
      const close = journal.close.bind(journal);
      journal.close = () => {
        journalHooks.onClose?.();
        close();
      };
      return journal;
    },
  };
});

// The real consentStore pulls in better-sqlite3 through database.ts; only its
// parser is wanted here.
vi.mock("../../database/database", () => ({
  loadAppSettings: vi.fn(() => ({})),
  saveAppSettings: vi.fn(),
  setStateSaveObserver: vi.fn(),
}));

vi.mock("../../database/consentStore", async (importActual) => {
  const actual = await importActual<typeof ConsentStoreModule>();
  return {
    parseConsentChoice: actual.parseConsentChoice,
    loadConsentState: vi.fn(),
    saveConsentChoice: vi.fn(),
  };
});

vi.mock("../../fs/readActiveViewRules", () => ({
  readActiveViewRules: vi.fn(async () => ({ status: "absent" })),
}));

vi.mock("@lore-vcs/sdk", () => ({ lore: {} }));

vi.mock("../../lore/loreWorkerManager", () => ({
  setWorkerLifecycleObserver: vi.fn(),
}));

// The real watchdog, with each instance kept so a test can see what reached it.
const watchdogs = vi.hoisted(
  () => [] as Array<{ suspend: () => void; resume: () => void }>
);
vi.mock("../stuckCommands", async (importActual) => {
  const actual = await importActual<typeof StuckCommandsModule>();
  return {
    ...actual,
    createStuckCommands: (
      ...args: Parameters<typeof actual.createStuckCommands>
    ) => {
      const watchdog = actual.createStuckCommands(...args);
      const spied = {
        ...watchdog,
        suspend: vi.fn(watchdog.suspend),
        resume: vi.fn(watchdog.resume),
      };
      watchdogs.push(spied);
      return spied;
    },
  };
});

// The real tracker, with each instance kept so a test can see which worker key
// reached it.
const goneTrackers = vi.hoisted(
  () =>
    [] as Array<{
      noteRequestedWorkerExit: (role: string, worker: number) => void;
      noteRequestedWorkerExited: (role: string, worker: number) => void;
    }>
);
vi.mock("../processGone", async (importActual) => {
  const actual = await importActual<typeof ProcessGoneModule>();
  return {
    ...actual,
    createProcessGone: (
      ...args: Parameters<typeof actual.createProcessGone>
    ) => {
      const tracker = actual.createProcessGone(...args);
      const spied = {
        ...tracker,
        noteRequestedWorkerExit: vi.fn(tracker.noteRequestedWorkerExit),
        noteRequestedWorkerExited: vi.fn(tracker.noteRequestedWorkerExited),
      };
      goneTrackers.push(spied);
      return spied;
    },
  };
});

vi.mock("electron", () => ({
  app: {
    on: vi.fn(),
    removeListener: vi.fn(),
    getAppMetrics: vi.fn(() => [
      {
        pid: 7,
        type: "Utility",
        name: "lore-worker-history",
        cpu: { percentCPUUsage: 1.5 },
        memory: { workingSetSize: 10, peakWorkingSetSize: 20 },
      },
    ]),
  },
  dialog: { showMessageBox: vi.fn() },
  BrowserWindow: { getFocusedWindow: vi.fn(), fromWebContents: vi.fn() },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
}));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function fakeIpcMain() {
  const handlers: Record<string, Handler> = Object.create(null);
  const listeners: Record<string, unknown> = Object.create(null);
  const ipcMain = {
    handlers,
    listeners,
    handle: vi.fn((channel: string, fn: Handler) => {
      handlers[channel] = fn;
    }),
    removeHandler: vi.fn((channel: string) => {
      delete handlers[channel];
    }),
    on: vi.fn((channel: string, fn: unknown) => {
      listeners[channel] = fn;
      return ipcMain;
    }),
    removeListener: vi.fn((channel: string, fn: unknown) => {
      if (listeners[channel] === fn) delete listeners[channel];
      return ipcMain;
    }),
  };
  return ipcMain;
}

type FakeIpcMain = ReturnType<typeof fakeIpcMain>;

const consent = (
  choice: "granted" | "denied" | undefined,
  needsPrompt: boolean
): ObservabilityConsentState => ({
  choice,
  dataListVersion: needsPrompt ? undefined : 1,
  needsPrompt,
});

let logsDir: string;
let runtimes: Array<ReturnType<typeof createObservabilityRuntime>>;

function setup(
  opts: { remote?: boolean; confirmGrant?: () => Promise<boolean> } = {}
) {
  fake.provider.capabilities.remote = opts.remote ?? true;
  const log = { warn: vi.fn() };
  const confirmGrant = vi.fn(opts.confirmGrant ?? (async () => true));
  const runtime = createObservabilityRuntime({ logsDir, log, confirmGrant });
  runtimes.push(runtime);
  const ipcMain = fakeIpcMain();
  return { runtime, ipcMain, log, confirmGrant };
}

function init(runtime: ReturnType<typeof setup>["runtime"], ipc: FakeIpcMain) {
  runtime.initIPC(ipc as unknown as Electron.IpcMain);
}

function invoke(ipc: FakeIpcMain, channel: string, ...args: unknown[]) {
  const handler = ipc.handlers[channel];
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({}, ...args);
}

let nextKey = 0;
// Returns the renderer key, which is what record payloads name.
function openOp(ipc: FakeIpcMain, senderId: number, key?: string): string {
  const handler = ipc.handlers[ipcEvent.OBSERVABILITY_OPERATION_OPEN];
  const chosen = key ?? `wiringKey${String(nextKey++).padStart(13, "0")}`;
  const accepted = handler(
    { sender: { id: senderId } },
    {
      key: chosen,
      kind: "selectFile",
      trigger: "user",
    }
  );
  if (!accepted) throw new Error("operation was not opened");
  return chosen;
}

function mintedId(
  runtime: ReturnType<typeof setup>["runtime"],
  senderId: number,
  key: string
): string {
  const id = runtime.operations.recordIdFor(senderId, key);
  if (id === undefined) throw new Error(`no minted id for ${key}`);
  return id;
}

function sendRecord(ipc: FakeIpcMain, senderId: number, payload: unknown) {
  const listener = ipc.listeners[ipcEvent.OBSERVABILITY_RECORD] as (
    event: unknown,
    payload: unknown
  ) => void;
  listener({ sender: { id: senderId } }, payload);
}

function runCommand(
  runtime: ReturnType<typeof setup>["runtime"],
  commandId: string,
  senderId?: number
) {
  const { timeline } = runtime;
  // The timeline's own clock: marks far from it are discarded as clock skew.
  const now = performance.timeOrigin + performance.now();
  const recordId = timeline.start(commandId, {
    command: "branchList",
    lane: "in-process",
    correlationId: `corr-${commandId}`,
    receivedAt: now,
    senderId,
  });
  timeline.mark(commandId, "dispatched");
  timeline.end(commandId, { status: 0, cancelled: false });
  timeline.handled(commandId, now + 1);
  return recordId;
}

function journalRecords(): Array<Record<string, unknown>> {
  const file = join(logsDir, `diagnostics-${process.pid}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Session records (such as the .lore-change counts) are flushed at shutdown too.
function journalCommandIds(): string[] {
  return journalRecords()
    .filter((r) => r.kind === "command")
    .map((r) => String(r.commandId ?? ""));
}

const providerRecordIds = () =>
  vi
    .mocked(fake.provider.record)
    .mock.calls.map(([r]) => r as { kind?: string; commandId?: string })
    .filter((r) => r.kind === "command")
    .map((r) => r.commandId);

beforeEach(() => {
  logsDir = mkdtempSync(join(tmpdir(), "obs-wiring-"));
  runtimes = [];
  vi.spyOn(fake.provider, "record");
  vi.spyOn(fake.provider, "setEnabled");
  vi.spyOn(fake.provider, "shutdown");
  vi.mocked(loadConsentState).mockReturnValue(consent(undefined, true));
  vi.mocked(saveConsentChoice).mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(loadConsentState).mockReset();
  vi.mocked(saveConsentChoice).mockReset();
  // Releases the module-level recordIPC registration between tests.
  for (const runtime of runtimes) await runtime.shutdown(0);
  rmSync(logsDir, { recursive: true, force: true });
});

describe("consent handlers", () => {
  it("CONSENT_GET returns the stored consent state", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const stored = consent("denied", false);
    vi.mocked(loadConsentState).mockReturnValue(stored);

    expect(await invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_GET)).toEqual(
      stored
    );
  });

  it.each([true, false])("CAPABILITIES reports remote: %s", async (remote) => {
    const { runtime, ipcMain } = setup({ remote });
    init(runtime, ipcMain);

    expect(await invoke(ipcMain, ipcEvent.OBSERVABILITY_CAPABILITIES)).toEqual({
      remote,
    });
  });

  it("CONSENT_SET granted saves the choice and enables the provider", async () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();

    await invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "granted");

    expect(saveConsentChoice).toHaveBeenCalledWith("granted");
    expect(fake.provider.setEnabled).toHaveBeenCalledWith(true);
  });

  it("CONSENT_SET denied disables the provider before the handler returns", async () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    await invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "granted");
    vi.mocked(fake.provider.setEnabled).mockClear();
    const stored = consent("denied", false);
    vi.mocked(loadConsentState).mockReturnValue(stored);

    const result = invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "denied"
    );

    expect(result).not.toBeInstanceOf(Promise);
    expect(result).toEqual({ state: stored, saved: true });
    expect(saveConsentChoice).toHaveBeenLastCalledWith("denied");
    expect(fake.provider.setEnabled).toHaveBeenCalledTimes(1);
    expect(fake.provider.setEnabled).toHaveBeenCalledWith(false);
  });

  it("disables the provider before saving denied", () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();
    let disabledBeforeSave: unknown[][] = [];
    vi.mocked(saveConsentChoice).mockImplementation(() => {
      disabledBeforeSave = [...vi.mocked(fake.provider.setEnabled).mock.calls];
    });

    invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "denied");

    expect(saveConsentChoice).toHaveBeenCalledWith("denied");
    expect(disabledBeforeSave).toEqual([[false]]);
  });

  it("stops forwarding records as soon as consent is withdrawn", async () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    await invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "granted");
    const before = runCommand(runtime, "before");

    invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "denied");
    runCommand(runtime, "after");

    expect(providerRecordIds()).toEqual([before]);
  });

  it.each([["yes"], [1], [null], [{ choice: "granted" }], [undefined]])(
    "CONSENT_SET ignores the invalid value %j",
    async (value) => {
      const { runtime, ipcMain, log, confirmGrant } = setup({ remote: true });
      init(runtime, ipcMain);
      vi.mocked(fake.provider.setEnabled).mockClear();

      const result = await invoke(
        ipcMain,
        ipcEvent.OBSERVABILITY_CONSENT_SET,
        value
      );

      expect(result).toEqual({ state: consent(undefined, true), saved: false });
      expect(saveConsentChoice).not.toHaveBeenCalled();
      expect(fake.provider.setEnabled).not.toHaveBeenCalled();
      expect(confirmGrant).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalled();
    }
  );

  it.each(["granted", "denied"])(
    "CONSENT_SET ignores %s without a remote provider",
    async (value) => {
      const { runtime, ipcMain, confirmGrant } = setup({ remote: false });
      init(runtime, ipcMain);
      vi.mocked(fake.provider.setEnabled).mockClear();

      const result = await invoke(
        ipcMain,
        ipcEvent.OBSERVABILITY_CONSENT_SET,
        value
      );

      expect(result).toEqual({ state: consent(undefined, true), saved: false });
      expect(saveConsentChoice).not.toHaveBeenCalled();
      expect(fake.provider.setEnabled).not.toHaveBeenCalled();
      expect(confirmGrant).not.toHaveBeenCalled();
    }
  );

  it("returns a prompt-needed state when the stored choice cannot be read", async () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    vi.mocked(loadConsentState).mockImplementation(() => {
      throw new Error("database closed");
    });

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "denied"
    );

    expect(result).toEqual({ state: { needsPrompt: true }, saved: false });
  });

  it("applies denied even when saving the choice throws", async () => {
    const { runtime, ipcMain, log } = setup({ remote: true });
    init(runtime, ipcMain);
    await invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "granted");
    const before = runCommand(runtime, "before");
    vi.mocked(fake.provider.setEnabled).mockClear();
    vi.mocked(saveConsentChoice).mockImplementation(() => {
      throw new Error("disk full");
    });

    invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "denied");
    runCommand(runtime, "after");

    expect(fake.provider.setEnabled).toHaveBeenCalledWith(false);
    expect(providerRecordIds()).toEqual([before]);
    expect(log.warn).toHaveBeenCalled();
  });

  it("does not apply granted when saving the choice throws", async () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();
    vi.mocked(saveConsentChoice).mockImplementation(() => {
      throw new Error("disk full");
    });

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    runCommand(runtime, "cmd");

    expect(result).toMatchObject({ saved: false });
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
    expect(fake.provider.record).not.toHaveBeenCalled();
  });
});

describe("grant confirmation", () => {
  it("keeps sharing off and stores denied when the user declines", async () => {
    const { runtime, ipcMain, confirmGrant } = setup({
      remote: true,
      confirmGrant: async () => false,
    });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();
    const stored = consent("denied", false);
    vi.mocked(loadConsentState).mockReturnValue(stored);

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    runCommand(runtime, "cmd");

    expect(confirmGrant).toHaveBeenCalledTimes(1);
    expect(saveConsentChoice).not.toHaveBeenCalledWith("granted");
    expect(saveConsentChoice).toHaveBeenCalledExactlyOnceWith("denied");
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
    expect(fake.provider.record).not.toHaveBeenCalled();
    expect(result).toEqual({ state: stored, saved: true, declined: true });
  });

  it("reports saved: false on a decline whose denied cannot be stored", async () => {
    const { runtime, ipcMain } = setup({
      remote: true,
      confirmGrant: async () => false,
    });
    init(runtime, ipcMain);
    vi.mocked(saveConsentChoice).mockImplementation(() => {
      throw new Error("disk full");
    });

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );

    expect(result).toMatchObject({ saved: false, declined: true });
  });

  it("grants once the user confirms", async () => {
    const { runtime, ipcMain, confirmGrant } = setup({ remote: true });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();
    const stored = consent("granted", false);
    vi.mocked(loadConsentState).mockReturnValue(stored);

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    const cmd = runCommand(runtime, "cmd");

    expect(confirmGrant).toHaveBeenCalledTimes(1);
    expect(saveConsentChoice).toHaveBeenCalledExactlyOnceWith("granted");
    expect(fake.provider.setEnabled).toHaveBeenCalledWith(true);
    expect(providerRecordIds()).toEqual([cmd]);
    expect(result).toEqual({ state: stored, saved: true });
  });

  it("does not save or enable anything until the dialog is answered", async () => {
    let answer!: (granted: boolean) => void;
    const { runtime, ipcMain } = setup({
      remote: true,
      confirmGrant: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();

    const pending = invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    await Promise.resolve();

    expect(saveConsentChoice).not.toHaveBeenCalled();
    expect(fake.provider.setEnabled).not.toHaveBeenCalled();
    answer(true);
    await pending;
    expect(fake.provider.setEnabled).toHaveBeenCalledWith(true);
  });

  it("keeps sharing on without asking again when consent is already granted", async () => {
    const stored = consent("granted", false);
    vi.mocked(loadConsentState).mockReturnValue(stored);
    const { runtime, ipcMain, confirmGrant } = setup({
      remote: true,
      confirmGrant: async () => false,
    });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    const cmd = runCommand(runtime, "cmd");

    expect(confirmGrant).not.toHaveBeenCalled();
    expect(saveConsentChoice).not.toHaveBeenCalled();
    expect(fake.provider.setEnabled).not.toHaveBeenCalled();
    expect(providerRecordIds()).toEqual([cmd]);
    expect(result).toEqual({ state: stored, saved: true });
  });

  it("still asks when the stored grant is for an older data list", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", true));
    const { runtime, ipcMain, confirmGrant } = setup({ remote: true });
    init(runtime, ipcMain);

    await invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "granted");

    expect(confirmGrant).toHaveBeenCalledTimes(1);
  });

  it("never asks for confirmation to deny", () => {
    const { runtime, ipcMain, confirmGrant } = setup({ remote: true });
    init(runtime, ipcMain);

    invoke(ipcMain, ipcEvent.OBSERVABILITY_CONSENT_SET, "denied");

    expect(confirmGrant).not.toHaveBeenCalled();
    expect(saveConsentChoice).toHaveBeenCalledExactlyOnceWith("denied");
  });

  it("leaves sharing off when saving a confirmed grant fails", async () => {
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();
    vi.mocked(saveConsentChoice).mockImplementation(() => {
      throw new Error("disk full");
    });

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    runCommand(runtime, "cmd");

    expect(result).toMatchObject({ saved: false });
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
    expect(fake.provider.record).not.toHaveBeenCalled();
  });

  it("treats a throwing confirmation as a decline", async () => {
    const { runtime, ipcMain } = setup({
      remote: true,
      confirmGrant: async () => {
        throw new Error("no window");
      },
    });
    init(runtime, ipcMain);

    const result = await invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );

    expect(result).toMatchObject({ saved: true, declined: true });
    expect(saveConsentChoice).toHaveBeenCalledExactlyOnceWith("denied");
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
  });

  it("does not grant when IPC is torn down while the dialog is open", async () => {
    let answer!: (granted: boolean) => void;
    const { runtime, ipcMain } = setup({
      remote: true,
      confirmGrant: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    init(runtime, ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();

    const pending = invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    runtime.shutdownIPC();
    answer(true);

    expect(await pending).toEqual({
      state: { needsPrompt: true },
      saved: false,
    });
    expect(saveConsentChoice).not.toHaveBeenCalled();
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
  });
});

describe("deny supersedes a pending grant", () => {
  function pendingGrant() {
    let answer!: (granted: boolean) => void;
    const ctx = setup({
      remote: true,
      confirmGrant: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    init(ctx.runtime, ctx.ipcMain);
    vi.mocked(fake.provider.setEnabled).mockClear();
    const pending = invoke(
      ctx.ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "granted"
    );
    return { ...ctx, pending, answer: (granted: boolean) => answer(granted) };
  }

  it("keeps sharing off when the dialog is confirmed after a deny", async () => {
    const { runtime, ipcMain, pending, answer } = pendingGrant();
    const stored = consent("denied", false);
    vi.mocked(loadConsentState).mockReturnValue(stored);

    const denied = invoke(
      ipcMain,
      ipcEvent.OBSERVABILITY_CONSENT_SET,
      "denied"
    );

    expect(denied).not.toBeInstanceOf(Promise);
    expect(denied).toEqual({ state: stored, saved: true });
    expect(fake.provider.setEnabled).toHaveBeenCalledExactlyOnceWith(false);

    answer(true);
    const result = await pending;
    runCommand(runtime, "after");

    expect(result).toEqual({ state: stored, saved: false, declined: true });
    expect(saveConsentChoice).not.toHaveBeenCalledWith("granted");
    expect(saveConsentChoice).toHaveBeenCalledExactlyOnceWith("denied");
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
    expect(fake.provider.record).not.toHaveBeenCalled();
  });

  it("returns declined when the dialog is declined", async () => {
    const { pending, answer } = pendingGrant();

    answer(false);

    expect(await pending).toMatchObject({ declined: true });
    expect(saveConsentChoice).not.toHaveBeenCalledWith("granted");
    expect(fake.provider.setEnabled).not.toHaveBeenCalledWith(true);
  });
});

describe("shutdownIPC", () => {
  it("removes the handlers and the record listener before shutdown", () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);

    runtime.shutdownIPC();

    expect(ipcMain.handlers).toEqual({});
    expect(ipcMain.listeners).toEqual({});
    expect(fake.provider.shutdown).not.toHaveBeenCalled();
  });

  it("is idempotent, including with a later shutdown", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);

    runtime.shutdownIPC();
    runtime.shutdownIPC();
    await runtime.shutdown(0);

    expect(ipcMain.removeHandler).toHaveBeenCalledTimes(4);
    expect(ipcMain.removeListener).toHaveBeenCalledTimes(1);
  });

  it("does nothing before initIPC", () => {
    const { runtime } = setup();

    expect(() => runtime.shutdownIPC()).not.toThrow();
  });
});

describe("operations", () => {
  const operationRecords = () =>
    journalRecords().filter((r) => r.kind === "operation");

  it("records one operation when its owner settles it", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const id = openOp(ipcMain, 1);
    const joined = runCommand(runtime, "cmd-1", 1);
    sendRecord(ipcMain, 1, {
      kind: "operationStep",
      operationId: id,
      step: {
        type: "ipc",
        channel: "loadRepositoryFile",
        durationMs: 3,
        startOffsetMs: 0,
        ok: true,
      },
    });
    sendRecord(ipcMain, 1, {
      kind: "operationJoined",
      operationId: id,
      commandId: "cmd-1",
    });
    sendRecord(ipcMain, 1, { kind: "operationCached", operationId: id });
    sendRecord(ipcMain, 1, {
      kind: "operationSettled",
      operationId: id,
      outcome: "ok",
      at: performance.timeOrigin + performance.now(),
    });

    const minted = mintedId(runtime, 1, id);
    expect(minted).toMatch(UUID);
    expect(minted).not.toBe(id);

    await runtime.shutdown(0);

    expect(operationRecords()).toEqual([
      expect.objectContaining({
        operationId: minted,
        operationKind: "selectFile",
        outcome: "ok",
        commands: { started: [], joined: [joined], cached: 1 },
        steps: [
          {
            type: "ipc",
            channel: "loadRepositoryFile",
            durationMs: 3,
            startOffsetMs: 0,
            ok: true,
          },
        ],
      }),
    ]);
  });

  it("routes a key by sender, so the same key in two windows stays apart", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const key = openOp(ipcMain, 1);
    openOp(ipcMain, 2, key);
    sendRecord(ipcMain, 2, { kind: "operationCached", operationId: key });
    sendRecord(ipcMain, 2, {
      kind: "operationSettled",
      operationId: key,
      outcome: "ok",
      at: performance.timeOrigin + performance.now(),
    });
    const ids = { 1: mintedId(runtime, 1, key), 2: mintedId(runtime, 2, key) };

    await runtime.shutdown(0);

    const records = operationRecords();
    expect(records.find((r) => r.operationId === ids[2])).toMatchObject({
      outcome: "ok",
      commands: { started: [], joined: [], cached: 1 },
    });
    expect(records.find((r) => r.operationId === ids[1])).toMatchObject({
      outcome: "abandoned",
      commands: { started: [], joined: [], cached: 0 },
    });
    expect(JSON.stringify(records)).not.toContain(key);
  });

  it("drops payloads for an operation another sender owns", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const id = openOp(ipcMain, 1);
    sendRecord(ipcMain, 2, { kind: "operationCached", operationId: id });
    sendRecord(ipcMain, 2, {
      kind: "operationFirstVisible",
      operationId: id,
      at: performance.timeOrigin + performance.now(),
      fallback: false,
    });
    sendRecord(ipcMain, 2, {
      kind: "operationSettled",
      operationId: id,
      outcome: "ok",
      at: performance.timeOrigin + performance.now(),
    });

    await runtime.shutdown(0);

    const [record] = operationRecords();
    expect(record).toMatchObject({ outcome: "abandoned" });
    expect(record.commands).toEqual({ started: [], joined: [], cached: 0 });
    expect(record.marks).not.toHaveProperty("firstVisible");
  });

  it("drops a join naming another sender's or an unknown command", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const id = openOp(ipcMain, 1);
    runCommand(runtime, "cmd-foreign", 2);
    for (const commandId of ["cmd-foreign", "secret-branch-name"]) {
      sendRecord(ipcMain, 1, {
        kind: "operationJoined",
        operationId: id,
        commandId,
      });
    }

    await runtime.shutdown(0);

    const [record] = operationRecords();
    expect(record.commands).toEqual({ started: [], joined: [], cached: 0 });
    expect(JSON.stringify(record)).not.toContain("secret");
  });

  it("journals only minted ids for started and joined commands", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const id = openOp(ipcMain, 1);
    const started = runtime.timeline.start("cmd-started", {
      command: "branchList",
      lane: "in-process",
      correlationId: "corr-started",
      receivedAt: performance.timeOrigin + performance.now(),
      operationId: mintedId(runtime, 1, id),
      senderId: 1,
    });
    expect(started).toMatch(UUID);
    runtime.operations.addCommand(1, id, started as string);
    runCommand(runtime, "cmd-joined", 1);
    sendRecord(ipcMain, 1, {
      kind: "operationJoined",
      operationId: id,
      commandId: "cmd-joined",
    });

    await runtime.shutdown(0);

    const [record] = operationRecords();
    const commands = record.commands as { started: string[]; joined: string[] };
    expect(commands.started).toHaveLength(1);
    expect(commands.joined).toHaveLength(1);
    for (const commandId of [...commands.started, ...commands.joined]) {
      expect(commandId).toMatch(UUID);
    }
    expect(JSON.stringify(record)).not.toContain("cmd-");
    expect(JSON.stringify(record)).not.toContain(id);
  });

  it("names only a superseder the same sender owns", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const first = openOp(ipcMain, 1);
    const foreign = openOp(ipcMain, 2);
    const second = openOp(ipcMain, 1);
    const third = openOp(ipcMain, 1);

    sendRecord(ipcMain, 2, {
      kind: "operationSuperseded",
      operationId: first,
      by: foreign,
    });
    expect(runtime.operations.openCount()).toBe(4);

    sendRecord(ipcMain, 1, {
      kind: "operationSuperseded",
      operationId: first,
      by: foreign,
    });
    sendRecord(ipcMain, 1, {
      kind: "operationSuperseded",
      operationId: third,
      by: second,
    });
    const ids = {
      first: mintedId(runtime, 1, first),
      foreign: mintedId(runtime, 2, foreign),
      second: mintedId(runtime, 1, second),
      third: mintedId(runtime, 1, third),
    };
    await runtime.shutdown(0);

    const records = operationRecords();
    const firstRecord = records.find((r) => r.operationId === ids.first);
    expect(firstRecord).toMatchObject({ outcome: "superseded" });
    expect(firstRecord).not.toHaveProperty("supersededBy");
    expect(records.find((r) => r.operationId === ids.third)).toEqual(
      expect.objectContaining({
        outcome: "superseded",
        supersededBy: ids.second,
      })
    );
    expect(records.find((r) => r.operationId === ids.foreign)).toMatchObject({
      outcome: "abandoned",
    });
    expect(JSON.stringify(records)).not.toContain("wiringKey");
  });

  it("abandons a sender's operations when its webContents is destroyed", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const listeners: Array<() => void> = [];
    const watched = {
      id: 7,
      once: (event: string, fn: () => void) => {
        if (event === "destroyed") listeners.push(fn);
      },
    };
    const open = ipcMain.handlers[ipcEvent.OBSERVABILITY_OPERATION_OPEN];
    const keys = ["destroyedKeyA", "destroyedKeyB"];
    for (const key of keys) {
      expect(
        open({ sender: watched }, { key, kind: "selectFile", trigger: "user" })
      ).toBe(true);
    }
    const ids = keys.map((key) => mintedId(runtime, 7, key));
    const survivor = openOp(ipcMain, 8);

    for (const fn of listeners) fn();

    expect(runtime.operations.openCount()).toBe(1);
    expect(runtime.operations.owns(7, keys[0])).toBe(false);
    sendRecord(ipcMain, 7, {
      kind: "operationSettled",
      operationId: keys[0],
      outcome: "ok",
      at: performance.timeOrigin + performance.now(),
    });
    await runtime.shutdown(0);

    const records = operationRecords();
    for (const id of ids) {
      expect(records.filter((r) => r.operationId === id)).toEqual([
        expect.objectContaining({ outcome: "abandoned" }),
      ]);
    }
    expect(
      records.find((r) => r.operationId === mintedId(runtime, 8, survivor))
    ).toMatchObject({ outcome: "abandoned" });
  });

  it("watches each sender's destroyed event once", () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const once = vi.fn();
    const open = ipcMain.handlers[ipcEvent.OBSERVABILITY_OPERATION_OPEN];
    for (const key of ["watchOnceA", "watchOnceB"]) {
      open(
        { sender: { id: 9, once } },
        { key, kind: "commit", trigger: "user" }
      );
    }
    const destroyed = once.mock.calls.filter(([e]) => e === "destroyed");
    // One from the open limiter, one from the operation registry.
    expect(destroyed).toHaveLength(2);
  });

  it("opens against the loaded repository", () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const open = vi.spyOn(runtime.operations, "open");
    runtime.onRepositoryLoaded("/repo");
    openOp(ipcMain, 1);
    runtime.onRepositoryUnloaded("/repo");
    openOp(ipcMain, 1);

    expect(open.mock.calls.map(([, req]) => req.repositoryRoot)).toEqual([
      "/repo",
      undefined,
    ]);
  });

  it("records startup when the first screen is usable", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const start = performance.timeOrigin + performance.now() - 50;
    runtime.markProcessStart(start);
    runtime.markAppReady();
    sendRecord(ipcMain, 1, {
      kind: "firstUsable",
      at: start + 10,
      screen: "tree",
    });

    await runtime.shutdown(0);

    expect(journalRecords().filter((r) => r.kind === "startup")).toEqual([
      expect.objectContaining({
        marks: expect.objectContaining({
          processStart: start,
          firstUsable: start + 10,
        }),
        firstUsableScreen: "tree",
      }),
    ]);
  });
});

describe("journal file", () => {
  it("writes to a journal named after this process", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    runCommand(runtime, "cmd");

    await runtime.shutdown(0);

    expect(existsSync(join(logsDir, `diagnostics-${process.pid}.jsonl`))).toBe(
      true
    );
    expect(existsSync(join(logsDir, "diagnostics.jsonl"))).toBe(false);
  });

  it("prunes other instances' journals at creation", () => {
    for (let pid = 1; pid <= 7; pid++) {
      const file = join(logsDir, `diagnostics-${pid}.jsonl`);
      writeFileSync(file, "{}\n");
      const at = new Date(Date.UTC(2026, 0, 1) - pid * 1000);
      utimesSync(file, at, at);
    }

    setup();

    expect(existsSync(join(logsDir, "diagnostics-5.jsonl"))).toBe(true);
    expect(existsSync(join(logsDir, "diagnostics-6.jsonl"))).toBe(false);
    expect(existsSync(join(logsDir, "diagnostics-7.jsonl"))).toBe(false);
  });
});

describe("shutdown", () => {
  it("journals a command that ended but was still waiting for handled, once", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    const now = performance.timeOrigin + performance.now();
    const recordId = runtime.timeline.start("quit", {
      command: "revisionSync",
      lane: "shared-worker",
      correlationId: "corr-quit",
      receivedAt: now,
    });
    runtime.timeline.end("quit", { status: 0, cancelled: false });
    let shutdownSawRecord = false;
    vi.mocked(fake.provider.shutdown).mockImplementation(async () => {
      shutdownSawRecord = providerRecordIds().includes(recordId);
    });

    await runtime.shutdown(100);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(journalCommandIds()).toEqual([recordId]);
    expect(shutdownSawRecord).toBe(true);
  });
});

describe("consent at startup", () => {
  it("forwards records when the stored choice is granted and current", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);

    const cmd = runCommand(runtime, "cmd");

    expect(fake.provider.setEnabled).toHaveBeenCalledWith(true);
    expect(providerRecordIds()).toEqual([cmd]);
    await runtime.shutdown(100);
    expect(journalCommandIds()).toEqual([cmd]);
  });

  it.each([
    ["granted but stale", consent("granted", true)],
    ["denied", consent("denied", false)],
    ["never asked", consent(undefined, true)],
  ])(
    "keeps records local when the stored choice is %s",
    async (_label, state) => {
      vi.mocked(loadConsentState).mockReturnValue(state);
      const { runtime, ipcMain } = setup({ remote: true });
      init(runtime, ipcMain);

      const cmd = runCommand(runtime, "cmd");

      expect(fake.provider.setEnabled).toHaveBeenCalledWith(false);
      expect(fake.provider.record).not.toHaveBeenCalled();
      await runtime.shutdown(100);
      expect(journalCommandIds()).toEqual([cmd]);
    }
  );

  it("keeps records local when the stored choice cannot be read", async () => {
    vi.mocked(loadConsentState).mockImplementation(() => {
      throw new Error("database closed");
    });
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);

    const cmd = runCommand(runtime, "cmd");

    expect(fake.provider.record).not.toHaveBeenCalled();
    await runtime.shutdown(100);
    expect(journalCommandIds()).toEqual([cmd]);
  });

  it("keeps records local before initIPC reads the stored choice", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime } = setup({ remote: true });

    const cmd = runCommand(runtime, "cmd");

    expect(loadConsentState).not.toHaveBeenCalled();
    expect(fake.provider.record).not.toHaveBeenCalled();
    await runtime.shutdown(100);
    expect(journalCommandIds()).toEqual([cmd]);
  });
});

describe("shutdown", () => {
  it("resolves when provider.shutdown rejects", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    vi.mocked(fake.provider.shutdown).mockRejectedValue(new Error("boom"));

    await expect(runtime.shutdown(1_000)).resolves.toBeUndefined();
    expect(fake.provider.shutdown).toHaveBeenCalledWith(1_000);
  });

  it("resolves at the deadline when provider.shutdown never settles", async () => {
    vi.useFakeTimers();
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    vi.mocked(fake.provider.shutdown).mockReturnValue(new Promise(() => {}));
    let settled = false;

    const done = runtime.shutdown(1_000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(settled).toBe(true);
  });

  it("removes the IPC handlers and the record listener", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    expect(Object.keys(ipcMain.handlers).sort()).toEqual(
      [
        ipcEvent.OBSERVABILITY_CAPABILITIES,
        ipcEvent.OBSERVABILITY_CONSENT_GET,
        ipcEvent.OBSERVABILITY_CONSENT_SET,
        ipcEvent.OBSERVABILITY_OPERATION_OPEN,
      ].sort()
    );
    expect(ipcMain.listeners[ipcEvent.OBSERVABILITY_RECORD]).toBeDefined();

    await runtime.shutdown(100);

    expect(ipcMain.handlers).toEqual({});
    expect(ipcMain.listeners).toEqual({});
  });

  it("flushes open operations and the session records before the journal closes", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const id = mintedId(runtime, 1, openOp(ipcMain, 1));
    sendRecord(ipcMain, 1, { kind: "stateSaveSend", sendMs: 4 });
    sendRecord(ipcMain, 1, { kind: "metaChange", outcome: "droppedInFlight" });
    const observer = vi.mocked(setStateSaveObserver).mock.calls.at(-1)?.[0];
    observer?.({ stringifyMs: 1, writeMs: 2, bytes: 200 * 1024 });

    await runtime.shutdown(0);

    const records = journalRecords();
    expect(records.filter((r) => r.kind === "operation")).toEqual([
      expect.objectContaining({ operationId: id, outcome: "abandoned" }),
    ]);
    expect(records.filter((r) => r.kind === "stateSaveSummary")).toEqual([
      expect.objectContaining({
        count: 1,
        reason: "quit",
        sendMs: { p50: 4, p95: 4, max: 4 },
        writeMs: { p50: 2, p95: 2, max: 2 },
        sizeBucket: "100KB-1MB",
      }),
    ]);
    expect(records.filter((r) => r.kind === "metaChangeCounts")).toEqual([
      expect.objectContaining({
        received: 0,
        droppedOwnWrite: 0,
        droppedInFlight: 1,
      }),
    ]);
    expect(setStateSaveObserver).toHaveBeenLastCalledWith(undefined);
  });

  it("flushes the journal before resolving, without waiting on its timer", async () => {
    vi.useFakeTimers();
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const cmd = runCommand(runtime, "cmd");
    expect(journalCommandIds()).toEqual([]);

    const done = runtime.shutdown(100);
    await vi.advanceTimersByTimeAsync(100);
    await done;

    expect(journalCommandIds()).toEqual([cmd]);
  });
});

describe("worker lifecycle and process samples", () => {
  const lifecycleObserver = () =>
    vi.mocked(setWorkerLifecycleObserver).mock.calls.at(-1)?.[0];
  const kindsSentToProvider = () =>
    vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => (r as { kind?: string }).kind);

  it("dod2: journals worker spawns and exits but never sends them, even with consent", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);

    lifecycleObserver()?.({
      type: "spawn",
      role: "lore-worker-dedicated",
      pid: 41,
      cause: "repositoryClone",
      spawnCount: 2,
    });
    lifecycleObserver()?.({
      type: "exit",
      role: "lore-worker-dedicated",
      workerKey: 1,
      pid: 41,
      exitCode: 0,
      reason: "completed",
      lifetimeMs: 900,
      commandsLost: 0,
    });
    lifecycleObserver()?.({
      type: "exit",
      role: "lore-worker-shared",
      workerKey: 2,
      pid: undefined,
      exitCode: 7,
      reason: "crash",
      lifetimeMs: 3,
      commandsLost: 2,
    });
    const cmd = runCommand(runtime, "cmd");
    await runtime.shutdown(0);

    expect(
      journalRecords().filter((r) => r.kind === "workerLifecycle")
    ).toEqual([
      {
        kind: "workerLifecycle",
        schemaVersion: 1,
        timestamp: expect.any(String),
        role: "lore-worker-dedicated",
        event: "spawn",
        pid: 41,
        cause: "repositoryClone",
        spawnCount: 2,
      },
      {
        kind: "workerLifecycle",
        schemaVersion: 1,
        timestamp: expect.any(String),
        role: "lore-worker-dedicated",
        event: "exit",
        pid: 41,
        exitCode: 0,
        reason: "completed",
        lifetimeMs: 900,
        commandsLost: 0,
      },
      {
        kind: "workerLifecycle",
        schemaVersion: 1,
        timestamp: expect.any(String),
        role: "lore-worker-shared",
        event: "exit",
        exitCode: 7,
        reason: "crash",
        lifetimeMs: 3,
        commandsLost: 2,
      },
    ]);
    const unspawned = journalRecords().filter(
      (r) => r.kind === "workerLifecycle" && r.reason === "crash"
    );
    expect(unspawned).toHaveLength(1);
    expect(Object.keys(unspawned[0])).not.toContain("pid");
    expect(providerRecordIds()).toEqual([cmd]);
    expect(kindsSentToProvider()).not.toContain("workerLifecycle");
    expect(setWorkerLifecycleObserver).toHaveBeenLastCalledWith(undefined);
  });

  it("dod3: journals a process sample every 60 s and stops on shutdown", async () => {
    vi.useFakeTimers();
    vi.mocked(app.getAppMetrics).mockClear();
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(app.getAppMetrics).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(app.getAppMetrics).toHaveBeenCalledTimes(1);
    const done = runtime.shutdown(0);
    await vi.advanceTimersByTimeAsync(0);
    await done;
    await vi.advanceTimersByTimeAsync(120_000);

    const samples = journalRecords().filter((r) => r.kind === "processSample");
    expect(samples).toEqual([
      expect.objectContaining({
        processCount: 1,
        mainHeapUsedBytes: expect.any(Number),
        processes: [
          {
            role: "lore-worker-history",
            pid: 7,
            cpuPercent: 1.5,
            workingSetKB: 10,
            peakWorkingSetKB: 20,
          },
        ],
      }),
    ]);
    expect(kindsSentToProvider()).not.toContain("processSample");
  });
});

describe("stuck commands", () => {
  it("stuck: journals a stuck read and the commands unfinished at quit before the journal closes, never sending them", async () => {
    vi.useFakeTimers();
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    const { timeline } = runtime;
    const now = performance.timeOrigin + performance.now();
    const start = (commandId: string, command: string) =>
      timeline.start(commandId, {
        command,
        lane: "shared-worker",
        correlationId: `corr-${commandId}`,
        repositoryRoot: logsDir,
        receivedAt: now,
      });
    const stuckId = start("stuck-cmd", "branchList");
    timeline.mark("stuck-cmd", "dispatched");
    start("cancelled-cmd", "revisionSync");

    await vi.advanceTimersByTimeAsync(40_000);
    // As after the workers stop: a cancelled command ends before shutdown.
    timeline.end("cancelled-cmd", { status: 1, cancelled: true });
    const done = runtime.shutdown(0);
    await vi.advanceTimersByTimeAsync(0);
    await done;

    const records = journalRecords();
    const kinds = records.map((r) => r.kind);
    expect(
      records.filter(
        (r) => r.kind === "stuckCommand" || r.kind === "unfinishedCommand"
      )
    ).toEqual([
      expect.objectContaining({
        kind: "stuckCommand",
        command: "branchList",
        level: 1,
        phase: "waiting",
      }),
      expect.objectContaining({
        kind: "unfinishedCommand",
        command: "branchList",
        highestLevel: 1,
        ageMs: expect.any(Number),
      }),
    ]);
    expect(kinds.indexOf("unfinishedCommand")).toBeLessThan(
      kinds.lastIndexOf("command")
    );
    const serialized = JSON.stringify(
      records.filter((r) => r.kind !== "command")
    );
    expect(serialized).not.toContain(logsDir);
    expect(serialized).not.toContain("stuck-cmd");
    expect(serialized).not.toContain(String(stuckId));
    const sentKinds = vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => (r as { kind?: string }).kind);
    expect(sentKinds).not.toContain("stuckCommand");
    expect(sentKinds).not.toContain("unfinishedCommand");

    const before = journalRecords().length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(journalRecords()).toHaveLength(before);
  });
});

describe("abandoned commands", () => {
  it("abandoned: journals a dead instance's commands at start, keeps its own file while commands run and removes it at quit", async () => {
    // A process that has exited, so its pid is not running.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const deadFile = join(logsDir, `inflight-${deadPid}.json`);
    writeFileSync(
      deadFile,
      JSON.stringify({
        schemaVersion: 1,
        truncated: 0,
        commands: [
          {
            command: "branchPush",
            lane: "dedicated-worker",
            phase: "waiting",
            ageMs: 42_000,
            startedAt: 1_765_000_000_000,
            lockWaitWarned: true,
          },
        ],
      })
    );
    vi.useFakeTimers();
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    expect(existsSync(deadFile)).toBe(false);

    const ownFile = join(logsDir, `inflight-${process.pid}.json`);
    runtime.timeline.start("running-cmd", {
      command: "branchList",
      lane: "shared-worker",
      correlationId: "corr-running-cmd",
      repositoryRoot: logsDir,
      receivedAt: performance.timeOrigin + performance.now(),
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const sidecar = readFileSync(ownFile, "utf8");
    expect(sidecar).toContain("branchList");
    expect(sidecar).not.toContain(logsDir);
    expect(sidecar).not.toContain("running-cmd");

    let presentWhileJournalCloses: boolean | undefined;
    journalHooks.onClose = () => {
      presentWhileJournalCloses = existsSync(ownFile);
    };
    try {
      const done = runtime.shutdown(0);
      await vi.advanceTimersByTimeAsync(0);
      await done;
    } finally {
      journalHooks.onClose = undefined;
    }
    expect(presentWhileJournalCloses).toBe(true);
    expect(existsSync(ownFile)).toBe(false);

    const records = journalRecords();
    expect(records.filter((r) => r.kind === "abandonedCommand")).toEqual([
      expect.objectContaining({
        command: "branchPush",
        lane: "dedicated-worker",
        lockWaitWarned: true,
        previousSessionEndedApproxAt: expect.any(String),
      }),
    ]);
    expect(records.map((r) => r.kind)).toContain("unfinishedCommand");
    const sentKinds = vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => (r as { kind?: string }).kind);
    expect(sentKinds).not.toContain("abandonedCommand");
  });
});

describe("stuck commands do not change command records", () => {
  it("stuck: a slow read with no lock signal is recorded as stuck, and its sent CommandRecord has no lockHolderCandidates", async () => {
    vi.useFakeTimers();
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    const { timeline } = runtime;
    const now = performance.timeOrigin + performance.now();
    for (const [id, command] of [
      ["other", "revisionSync"],
      ["slow", "branchList"],
    ]) {
      timeline.start(id, {
        command,
        lane: "shared-worker",
        correlationId: `corr-${id}`,
        repositoryRoot: logsDir,
        receivedAt: now,
      });
      timeline.mark(id, "dispatched");
      // Candidates are commands dispatched strictly earlier.
      await vi.advanceTimersByTimeAsync(1);
    }

    await vi.advanceTimersByTimeAsync(30_000);
    timeline.end("slow", { status: 0, cancelled: false });
    timeline.handled("slow", performance.timeOrigin + performance.now());
    const done = runtime.shutdown(0);
    await vi.advanceTimersByTimeAsync(0);
    await done;

    expect(journalRecords().filter((r) => r.kind === "stuckCommand")).toEqual([
      expect.objectContaining({
        command: "branchList",
        level: 1,
        lockHolderCandidates: [
          expect.objectContaining({ kind: "command", command: "revisionSync" }),
        ],
      }),
    ]);

    const sent = vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => r as Record<string, unknown>)
      .filter((r) => r.kind === "command");
    expect(sent).toEqual([expect.objectContaining({ command: "branchList" })]);
    expect(sent[0]).not.toHaveProperty("lockHolderCandidates");
  });
});

describe("freeze detection", () => {
  const windowListener = () => {
    const call = vi
      .mocked(app.on)
      .mock.calls.findLast(([event]) => event === "browser-window-created");
    if (!call) throw new Error("browser-window-created is not watched");
    return call[1] as (event: unknown, window: unknown) => void;
  };

  it("dod2: watches created windows and journals one still unresponsive at quit, never sending it", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    const onCreated = windowListener();
    const win = new EventEmitter();
    setWindowKind(win, "about");
    onCreated({}, win);

    win.emit("unresponsive");
    await runtime.shutdown(0);

    expect(app.removeListener).toHaveBeenCalledWith(
      "browser-window-created",
      onCreated
    );
    expect(win.listenerCount("unresponsive")).toBe(0);
    const freezes = journalRecords().filter(
      (r) => r.kind === "windowUnresponsive"
    );
    expect(freezes).toEqual([
      expect.objectContaining({
        windowKind: "about",
        event: "unresponsive",
        commandsInFlight: { total: 0, commands: [] },
        openOperations: { total: 0, operations: [] },
      }),
      expect.objectContaining({
        windowKind: "about",
        event: "stillUnresponsiveAtQuit",
        durationMs: expect.any(Number),
      }),
    ]);
    const sentKinds = vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => (r as { kind?: string }).kind);
    expect(sentKinds).not.toContain("windowUnresponsive");
  });

  it("dod2: journals the last window closed while unresponsive before shutdown closes the journal", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const win = new EventEmitter();
    setWindowKind(win, "main");
    windowListener()({}, win);
    win.emit("unresponsive");

    // Windows and Linux: the last closed fires before window-all-closed starts shutdown.
    win.emit("closed");
    await runtime.shutdown(0);

    expect(
      journalRecords()
        .filter((r) => r.kind === "windowUnresponsive")
        .map((r) => [r.windowKind, r.event])
    ).toEqual([
      ["main", "unresponsive"],
      ["main", "closedWhileUnresponsive"],
    ]);
  });
});

describe("longtask: renderer long tasks", () => {
  it("longtask: journals a valid payload with the sender's window kind, never sending it", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    const win = new EventEmitter();
    setWindowKind(win, "about");
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(
      win as unknown as Electron.BrowserWindow
    );

    sendRecord(ipcMain, 41, {
      kind: "longTasks",
      count: 2,
      totalMs: 700,
      longestMs: 450,
      duringOperations: { sync: 1 },
    });
    await runtime.shutdown(0);

    expect(BrowserWindow.fromWebContents).toHaveBeenCalledWith({ id: 41 });
    expect(
      journalRecords().filter((r) => r.kind === "rendererLongTasks")
    ).toEqual([
      expect.objectContaining({
        kind: "rendererLongTasks",
        windowKind: "about",
        thresholdMs: 200,
        count: 2,
        totalMs: 700,
        longestMs: 450,
        duringOperations: { sync: 1 },
      }),
    ]);
    const sentKinds = vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => (r as { kind?: string }).kind);
    expect(sentKinds).not.toContain("rendererLongTasks");
  });
});

describe("process gone", () => {
  const appListener = (name: string) => {
    const call = vi.mocked(app.on).mock.calls.findLast(([e]) => e === name);
    if (!call) throw new Error(`${name} is not watched`);
    return call[1] as (event: unknown, arg: unknown) => void;
  };
  const lifecycleObserver = () =>
    vi.mocked(setWorkerLifecycleObserver).mock.calls.at(-1)?.[0];
  const gone = () => journalRecords().filter((r) => r.kind === "processGone");
  const workerExit = (reason: "cancel-kill" | "crash", workerKey: number) => ({
    type: "exit" as const,
    role: "lore-worker-dedicated" as const,
    workerKey,
    pid: 41,
    exitCode: 1,
    reason,
    lifetimeMs: 5,
    commandsLost: reason === "crash" ? 1 : 0,
  });

  it("gone: journals child and renderer exits with role and window kind, never sending them, even with consent", async () => {
    vi.mocked(loadConsentState).mockReturnValue(consent("granted", false));
    const { runtime, ipcMain } = setup({ remote: true });
    init(runtime, ipcMain);
    const win = Object.assign(new EventEmitter(), {
      webContents: new EventEmitter(),
    });
    appListener("browser-window-created")({}, win);
    setWindowKind(win, "about");

    appListener("child-process-gone")(
      {},
      { type: "GPU", reason: "crashed", exitCode: 139, name: "GPU" }
    );
    win.webContents.emit(
      "render-process-gone",
      {},
      { reason: "clean-exit", exitCode: 0 }
    );
    await runtime.shutdown(0);

    expect(gone()).toEqual([
      expect.objectContaining({
        processRole: "gpu",
        reason: "crashed",
        exitCode: 139,
        clean: false,
      }),
      expect.objectContaining({
        processRole: "renderer",
        windowKind: "about",
        reason: "clean-exit",
        exitCode: 0,
        clean: true,
      }),
    ]);
    expect(gone()[0]).not.toHaveProperty("windowKind");
    const sentKinds = vi
      .mocked(fake.provider.record)
      .mock.calls.map(([r]) => (r as { kind?: string }).kind);
    expect(sentKinds).not.toContain("processGone");
  });

  it("gone: journals a manager-requested worker kill as expected whichever of child-process-gone and its exit comes first, and an unrequested exit as unexpected", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const childGone = appListener("child-process-gone");
    const killed = {
      type: "Utility",
      serviceName: "lore-worker-dedicated",
      reason: "killed",
      exitCode: 1,
    };

    const requested = (workerKey: number) => ({
      type: "exitRequested" as const,
      role: "lore-worker-dedicated" as const,
      workerKey,
      reason: "cancel-kill" as const,
    });
    lifecycleObserver()?.(requested(1));
    childGone({}, killed);
    lifecycleObserver()?.(workerExit("cancel-kill", 1));
    lifecycleObserver()?.(requested(2));
    lifecycleObserver()?.(workerExit("cancel-kill", 2));
    childGone({}, killed);
    lifecycleObserver()?.(workerExit("crash", 3));
    childGone({}, { ...killed, reason: "crashed" });
    await runtime.shutdown(0);

    expect(gone()).toEqual([
      expect.objectContaining({
        processRole: "lore-worker-dedicated",
        reason: "killed",
        expectedExit: true,
      }),
      expect.objectContaining({
        processRole: "lore-worker-dedicated",
        reason: "killed",
        expectedExit: true,
      }),
      expect.objectContaining({
        processRole: "lore-worker-dedicated",
        reason: "crashed",
        expectedExit: false,
      }),
    ]);
    expect(
      journalRecords()
        .filter((r) => r.kind === "workerLifecycle")
        .map((r) => [r.reason, r.commandsLost])
    ).toEqual([
      ["cancel-kill", 0],
      ["cancel-kill", 0],
      ["crash", 1],
    ]);
  });

  it("gone: passes each worker's key to the tracker and flags two overlapping requested exits whose first gone precedes its exit", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const tracker = goneTrackers.at(-1);
    const childGone = appListener("child-process-gone");
    const killed = {
      type: "Utility",
      serviceName: "lore-worker-dedicated",
      reason: "killed",
      exitCode: 1,
    };
    const requested = (workerKey: number) => ({
      type: "exitRequested" as const,
      role: "lore-worker-dedicated" as const,
      workerKey,
      reason: "cancel-kill" as const,
    });

    lifecycleObserver()?.(requested(1));
    lifecycleObserver()?.(requested(2));
    childGone({}, killed);
    lifecycleObserver()?.(workerExit("cancel-kill", 2));
    lifecycleObserver()?.(workerExit("cancel-kill", 1));
    childGone({}, killed);
    lifecycleObserver()?.(workerExit("crash", 3));
    await runtime.shutdown(0);

    expect(tracker?.noteRequestedWorkerExit).toHaveBeenNthCalledWith(
      1,
      "lore-worker-dedicated",
      1
    );
    expect(tracker?.noteRequestedWorkerExit).toHaveBeenNthCalledWith(
      2,
      "lore-worker-dedicated",
      2
    );
    expect(vi.mocked(tracker!.noteRequestedWorkerExited).mock.calls).toEqual([
      ["lore-worker-dedicated", 2],
      ["lore-worker-dedicated", 1],
    ]);
    expect(gone().map((r) => r.expectedExit)).toEqual([true, true]);
    expect(
      journalRecords().filter((r) => r.kind === "workerLifecycle")
    ).not.toContainEqual(
      expect.objectContaining({ workerKey: expect.anything() })
    );
  });

  it("gone: journals a crash of a watched embedded view as its kind, and stops at shutdown", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const view = new EventEmitter();
    runtime.watchRendererView(
      view as unknown as Electron.WebContents,
      "console"
    );

    view.emit("render-process-gone", {}, { reason: "crashed", exitCode: 3 });
    await runtime.shutdown(0);
    view.emit("render-process-gone", {}, { reason: "crashed", exitCode: 4 });

    expect(gone()).toEqual([
      expect.objectContaining({
        processRole: "renderer",
        windowKind: "console",
        exitCode: 3,
      }),
    ]);
    expect(view.listenerCount("render-process-gone")).toBe(0);
  });

  it("gone: removes the app listener on shutdown and a window's listener on close", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const onGone = appListener("child-process-gone");
    const closed = Object.assign(new EventEmitter(), {
      webContents: new EventEmitter(),
    });
    const open = Object.assign(new EventEmitter(), {
      webContents: new EventEmitter(),
    });
    appListener("browser-window-created")({}, closed);
    appListener("browser-window-created")({}, open);

    closed.emit("closed");
    expect(closed.webContents.listenerCount("render-process-gone")).toBe(0);
    expect(open.webContents.listenerCount("render-process-gone")).toBe(1);

    await runtime.shutdown(0);
    expect(app.removeListener).toHaveBeenCalledWith(
      "child-process-gone",
      onGone
    );
    expect(open.webContents.listenerCount("render-process-gone")).toBe(0);

    onGone({}, { type: "GPU", reason: "crashed", exitCode: 1 });
    open.webContents.emit(
      "render-process-gone",
      {},
      { reason: "crashed", exitCode: 1 }
    );
    expect(gone()).toEqual([]);
  });
});

describe("watchdog sleep handling", () => {
  it("sleep: listens for suspend and resume for the watchdog and stops at shutdown", async () => {
    const { runtime, ipcMain } = setup();
    init(runtime, ipcMain);
    const listener = (event: string) => {
      const call = vi
        .mocked(powerMonitor.on)
        .mock.calls.findLast(([name]) => name === event);
      if (!call) throw new Error(`${event} is not watched`);
      return call[1] as () => void;
    };
    const onSuspend = listener("suspend");
    const onResume = listener("resume");
    const watchdog = watchdogs.at(-1);
    expect(watchdog).toBeDefined();
    onSuspend();
    expect(watchdog?.suspend).toHaveBeenCalledTimes(1);
    expect(watchdog?.resume).not.toHaveBeenCalled();
    onResume();
    expect(watchdog?.resume).toHaveBeenCalledTimes(1);

    await runtime.shutdown(0);

    expect(powerMonitor.removeListener).toHaveBeenCalledWith(
      "suspend",
      onSuspend
    );
    expect(powerMonitor.removeListener).toHaveBeenCalledWith(
      "resume",
      onResume
    );
  });
});
