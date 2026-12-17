// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockedFunction,
} from "vitest";

import type * as MgmtModuleNs from "../pluginManagementIPC";
import type { PluginManifest } from "@lore-vcs/desktop-plugins-sdk";
import type {
  PluginMgmtInspectArgs,
  PluginMgmtInspectResult,
  PluginMgmtInstallArgs,
  PluginMgmtInstallProgressPayload,
  PluginMgmtInstallResult,
  PluginMgmtLinkDevResult,
  PluginRendererErrorStage,
} from "@shared/plugins/pluginManagementIpc";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return {
    default: fns,
    ...fns,
  };
});

// The real installer pulls in electron and the better-sqlite3-backed registry,
// neither of which loads under plain Node.
vi.mock("../install/installPluginFromZip", () => ({
  inspectPluginZip: vi.fn(),
  installPluginFromZip: vi.fn(),
  makeInstallDeps: vi.fn(),
}));

// The real link flow imports electron for dialog + app, which do not load
// under plain Node; the handler takes the injected linkDev in these tests.
vi.mock("../dev/linkDevFolder", () => ({
  linkDevFolder: vi.fn(),
}));

type AsyncMock = MockedFunction<(...args: unknown[]) => Promise<unknown>>;
type SyncMock = MockedFunction<(...args: unknown[]) => unknown>;

type MgmtModule = typeof MgmtModuleNs;
type InstallModule = {
  installPluginFromZip: AsyncMock;
  makeInstallDeps: SyncMock;
};
type LinkDevModule = { linkDevFolder: AsyncMock };
type ElectronLog = { warn: MockedFunction<(...args: unknown[]) => void> };

// Bound per test in beforeEach, not at import time: the lifecycle queue the
// handlers share is the real one, and shutdown leaves it closed for good, so
// each test runs against a module graph of its own.
let initPluginManagementIPC: MgmtModule["initPluginManagementIPC"];
let shutdownPluginManagementIPC: MgmtModule["shutdownPluginManagementIPC"];
let installModule: InstallModule;
let linkDevModule: LinkDevModule;
let electronLog: ElectronLog;

const MGMT_CHANNELS: string[] = [
  ipcEvent.PLUGIN_MGMT_LIST,
  ipcEvent.PLUGIN_MGMT_ENABLE,
  ipcEvent.PLUGIN_MGMT_DISABLE,
  ipcEvent.PLUGIN_MGMT_UNINSTALL,
  ipcEvent.PLUGIN_MGMT_INSTALL,
  ipcEvent.PLUGIN_MGMT_INSPECT,
  ipcEvent.PLUGIN_MGMT_README,
  ipcEvent.PLUGIN_MGMT_REVEAL,
  ipcEvent.PLUGIN_MGMT_LINK_DEV,
  ipcEvent.PLUGIN_MGMT_UNLINK_DEV,
];

type Handler = (event: unknown, ...args: unknown[]) => unknown;

let handlers: Record<string, Handler>;
let removed: string[];
let ipcMain: Electron.IpcMain;
let runtime: ReturnType<typeof makeRuntimeMocks>;

type Listener = (event: unknown, payload: unknown) => void;
let listeners: Record<string, Listener[]>;

function makeStubIpcMain(): Electron.IpcMain {
  handlers = Object.create(null);
  listeners = Object.create(null);
  removed = [];
  const stub = {
    handle: vi.fn((channel: string, fn: Handler) => {
      handlers[channel] = fn;
    }),
    removeHandler: vi.fn((channel: string) => {
      removed.push(channel);
      delete handlers[channel];
    }),
    on: vi.fn((channel: string, fn: Listener) => {
      (listeners[channel] ??= []).push(fn);
    }),
    removeListener: vi.fn((channel: string, fn: Listener) => {
      listeners[channel] = (listeners[channel] ?? []).filter((l) => l !== fn);
    }),
  };
  return stub as unknown as Electron.IpcMain;
}

function sendOn(channel: string, payload: unknown): void {
  for (const listener of listeners[channel] ?? []) listener({}, payload);
}

// `satisfies` rather than a return annotation: the mock types must stay
// visible to the assertions, while still failing to compile if the runtime
// surface drifts.
function makeRuntimeMocks() {
  return {
    listRecords: vi.fn((): PluginRecord[] => []),
    readReadme: vi.fn((_pluginId: string): string | null => null),
    revealPluginFolder: vi.fn(
      async (_pluginId: string): Promise<void> => undefined
    ),
    enable: vi.fn(async (_pluginId: string): Promise<void> => undefined),
    disable: vi.fn(async (_pluginId: string): Promise<void> => undefined),
    uninstall: vi.fn(async (_pluginId: string): Promise<void> => undefined),
    retire: vi.fn(async (_pluginId: string): Promise<void> => undefined),
    installFromDirectory: vi.fn(
      async (_dir: string, _source: "user" | "dev"): Promise<void> => undefined
    ),
    linkDevDirectory: vi.fn(
      async (_dir: string): Promise<PluginMgmtLinkDevResult> => ({
        status: "linked",
        pluginId: "@scope/plugin",
      })
    ),
    unlinkDev: vi.fn(async (_pluginId: string): Promise<void> => undefined),
    broadcastInstallProgress: vi.fn(
      (_payload: PluginMgmtInstallProgressPayload): void => undefined
    ),
    getInstalledManifest: vi.fn((pluginId: string) =>
      pluginId === "@scope/plugin"
        ? ({ id: pluginId } as unknown as PluginManifest)
        : undefined
    ),
    recordRendererError: vi.fn(
      (
        _pluginId: string,
        _stage: PluginRendererErrorStage,
        _message: string
      ): void => undefined
    ),
    markRendererLive: vi.fn(
      (_pluginId: string, _generation: number): void => undefined
    ),
  } satisfies MgmtModuleNs.PluginManagementRuntime;
}

function handlerFor(channel: string): Handler {
  const handler = handlers[channel];
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler;
}

type Deferred = {
  promise: Promise<PluginMgmtInstallResult>;
  resolve: (value: PluginMgmtInstallResult) => void;
  reject: (reason: Error) => void;
};

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  let reject!: Deferred["reject"];
  const promise = new Promise<PluginMgmtInstallResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Lets any already-settled promise reactions run.
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function init(options?: MgmtModuleNs.PluginManagementIPCOptions): void {
  initPluginManagementIPC(ipcMain, runtime, options);
}

beforeEach(async () => {
  vi.resetModules();
  const mgmt = await import("../pluginManagementIPC");
  initPluginManagementIPC = mgmt.initPluginManagementIPC;
  shutdownPluginManagementIPC = mgmt.shutdownPluginManagementIPC;
  const install = await import("../install/installPluginFromZip");
  installModule = install as unknown as InstallModule;
  const linkDev = await import("../dev/linkDevFolder");
  linkDevModule = linkDev as unknown as LinkDevModule;
  const logModule = await import("electron-log");
  electronLog = logModule.default as unknown as ElectronLog;
  ipcMain = makeStubIpcMain();
  runtime = makeRuntimeMocks();
  // resetModules leaves vi.mock factory output in place, so the mocks the
  // re-imported graph sees are the ones the last test left behind.
  installModule.installPluginFromZip.mockReset();
  installModule.makeInstallDeps.mockReset();
  linkDevModule.linkDevFolder.mockReset();
  electronLog.warn.mockClear();
});

describe("pluginManagementIPC registration", () => {
  it("registers every plugin-management channel", () => {
    init();

    expect(Object.keys(handlers).sort()).toEqual([...MGMT_CHANNELS].sort());
  });

  it("removes exactly the channels it registered", async () => {
    init();

    await shutdownPluginManagementIPC(ipcMain);

    expect([...removed].sort()).toEqual([...MGMT_CHANNELS].sort());
    expect(Object.keys(handlers)).toEqual([]);
  });
});

describe("pluginManagementIPC list", () => {
  it("returns the runtime's records without touching the installer", async () => {
    const records: PluginRecord[] = [
      {
        id: "@scope/plugin",
        version: "1.0.0",
        source: "user",
        userDisabled: false,
        phase: null,
        hasReadme: false,
        needsRestart: false,
      },
    ];
    runtime.listRecords.mockReturnValue(records);
    init();

    await expect(handlerFor(ipcEvent.PLUGIN_MGMT_LIST)({})).resolves.toEqual(
      records
    );
    expect(installModule.installPluginFromZip).not.toHaveBeenCalled();
    expect(installModule.makeInstallDeps).not.toHaveBeenCalled();
  });
});

describe("pluginManagementIPC plugin-id handlers", () => {
  const cases = [
    { channel: ipcEvent.PLUGIN_MGMT_ENABLE, method: "enable" },
    { channel: ipcEvent.PLUGIN_MGMT_DISABLE, method: "disable" },
    { channel: ipcEvent.PLUGIN_MGMT_UNINSTALL, method: "uninstall" },
    { channel: ipcEvent.PLUGIN_MGMT_README, method: "readReadme" },
    { channel: ipcEvent.PLUGIN_MGMT_REVEAL, method: "revealPluginFolder" },
  ] as const;

  const rejected: { name: string; arg: unknown }[] = [
    { name: "an empty string", arg: "" },
    { name: "a non-string", arg: { id: "@scope/plugin" } },
    { name: "undefined", arg: undefined },
    { name: "an id containing NUL", arg: "@scope/pl\0ugin" },
    { name: "an over-long id", arg: `@scope/${"a".repeat(300)}` },
  ];

  for (const { channel, method } of cases) {
    it(`${channel} forwards the id to runtime.${method}`, async () => {
      init();

      await handlerFor(channel)({}, "@scope/plugin");

      expect(runtime[method]).toHaveBeenCalledWith("@scope/plugin");
    });

    for (const { name, arg } of rejected) {
      it(`${channel} rejects ${name}`, async () => {
        init();

        await expect(handlerFor(channel)({}, arg)).rejects.toThrow(
          "Invalid plugin id"
        );
        expect(runtime[method]).not.toHaveBeenCalled();
      });
    }
  }

  it("readme returns the runtime's markdown", async () => {
    runtime.readReadme.mockReturnValue("# Hello");
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_README)({}, "@scope/plugin")
    ).resolves.toBe("# Hello");
  });

  it("readme returns null when the plugin ships no README", async () => {
    runtime.readReadme.mockReturnValue(null);
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_README)({}, "@scope/plugin")
    ).resolves.toBeNull();
  });

  it("reveal surfaces the runtime's not-found rejection", async () => {
    runtime.revealPluginFolder.mockRejectedValue(
      new Error("Plugin folder not found")
    );
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_REVEAL)({}, "@scope/plugin")
    ).rejects.toThrow("Plugin folder not found");
    expect(electronLog.warn).toHaveBeenCalledWith(
      `[plugins] ${ipcEvent.PLUGIN_MGMT_REVEAL} failed: Plugin folder not found`
    );
  });
});

describe("pluginManagementIPC install", () => {
  const installed: PluginMgmtInstallResult = {
    status: "installed",
    pluginId: "@scope/plugin",
  };

  function installArgs(
    extra: Partial<PluginMgmtInstallArgs> = {}
  ): PluginMgmtInstallArgs {
    return {
      zipPath: "/tmp/plugin.zip",
      origin: "picker",
      installId: "install-1",
      ...extra,
    };
  }

  it("calls the injected installer with the raw args and returns its result", async () => {
    const install = vi.fn(
      (_args: PluginMgmtInstallArgs): Promise<PluginMgmtInstallResult> =>
        Promise.resolve(installed)
    );
    const args = installArgs();
    const sender = { id: 7 };
    init({ install });

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)({ sender }, args)
    ).resolves.toEqual(installed);
    expect(install).toHaveBeenCalledWith(args, sender);
    expect(installModule.installPluginFromZip).not.toHaveBeenCalled();
  });

  it("bounds how many inspections run at once", async () => {
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const inspect = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active -= 1;
      return { status: "valid" as const, pluginId: "@a/b", version: "1.0.0" };
    });
    const { MAX_CONCURRENT_INSPECTS } = await import("../pluginManagementIPC");
    init({ inspect });
    const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSPECT);

    const all = Promise.all(
      Array.from({ length: 8 }, () =>
        handler({}, { zipPath: "/a.zip", origin: "drop" })
      )
    );
    while (inspect.mock.calls.length < 8 || active > 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      gates.shift()?.();
    }
    await all;

    expect(inspect).toHaveBeenCalledTimes(8);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_INSPECTS);
  });

  it("rejects inspections beyond the pending cap", async () => {
    const parked = deferred();
    const inspect = vi.fn(() => parked.promise as never);
    const { MAX_CONCURRENT_INSPECTS, MAX_PENDING_INSPECTS } =
      await import("../pluginManagementIPC");
    init({ inspect });
    const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSPECT);
    const args = { zipPath: "/a.zip", origin: "picker" };

    const accepted = Array.from(
      { length: MAX_CONCURRENT_INSPECTS + MAX_PENDING_INSPECTS },
      () => handler({}, args) as Promise<unknown>
    );
    await expect(handler({}, args)).rejects.toThrow(
      "Too many pending requests"
    );
    expect(inspect).toHaveBeenCalledTimes(MAX_CONCURRENT_INSPECTS);

    parked.resolve({ status: "valid", pluginId: "@a/b", version: "1" });
    await Promise.all(accepted);
    expect(inspect).toHaveBeenCalledTimes(accepted.length);
  });

  it("falls back to installPluginFromZip with deps built from the runtime", async () => {
    const deps = { marker: "deps" };
    const result: PluginMgmtInstallResult = {
      status: "declined",
      pluginId: "@scope/plugin",
    };
    installModule.makeInstallDeps.mockReturnValue(deps);
    installModule.installPluginFromZip.mockResolvedValue(result);
    const args = installArgs();
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)({}, args)
    ).resolves.toEqual(result);
    expect(installModule.makeInstallDeps).toHaveBeenCalledWith(
      runtime,
      expect.any(Function)
    );
    expect(installModule.installPluginFromZip).toHaveBeenCalledWith(args, deps);
  });

  // Two installs in flight at once would race over the same plugin folder,
  // so the handler runs them strictly one after another.
  describe("serialisation", () => {
    it("starts the second install only after the first settles", async () => {
      const first = deferred();
      const second = deferred();
      const install = vi
        .fn<(args: PluginMgmtInstallArgs) => Promise<PluginMgmtInstallResult>>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      init({ install });
      const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);

      const firstResult = handler({}, installArgs({ installId: "a" }));
      const secondResult = handler({}, installArgs({ installId: "b" }));
      await flush();

      expect(install).toHaveBeenCalledTimes(1);
      expect(install).toHaveBeenLastCalledWith(
        installArgs({ installId: "a" }),
        undefined
      );

      first.resolve(installed);
      await expect(firstResult).resolves.toEqual(installed);
      await flush();

      expect(install).toHaveBeenCalledTimes(2);
      expect(install).toHaveBeenLastCalledWith(
        installArgs({ installId: "b" }),
        undefined
      );

      const other: PluginMgmtInstallResult = {
        status: "installed",
        pluginId: "@scope/other",
      };
      second.resolve(other);
      await expect(secondResult).resolves.toEqual(other);
    });

    it("runs the second install after the first rejects, and each caller gets its own outcome", async () => {
      const first = deferred();
      const second = deferred();
      const install = vi
        .fn<(args: PluginMgmtInstallArgs) => Promise<PluginMgmtInstallResult>>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      init({ install });
      const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);

      const firstResult = handler({}, installArgs({ installId: "a" }));
      const secondResult = handler({}, installArgs({ installId: "b" }));
      await flush();
      expect(install).toHaveBeenCalledTimes(1);

      first.reject(new Error("first exploded"));
      await expect(firstResult).rejects.toThrow("first exploded");
      await flush();

      expect(install).toHaveBeenCalledTimes(2);
      second.resolve(installed);
      await expect(secondResult).resolves.toEqual(installed);
    });

    // The queue is bounded so an untrusted renderer cannot park unlimited
    // invokes behind one install that never settles.
    describe("depth bound", () => {
      const MAX = 8;

      // Fake installer keyed by installId: only the head of the queue ever
      // reaches install(), so a call-order mock would hand later gates to the
      // wrong request.
      function gatedInstaller() {
        // Null-prototype: keyed by the renderer-minted installId.
        const gates: Record<string, Deferred> = Object.create(null);
        const install = vi.fn(
          (args: PluginMgmtInstallArgs): Promise<PluginMgmtInstallResult> =>
            gates[args.installId]?.promise ?? Promise.resolve(installed)
        );
        const park = (installId: string) => (gates[installId] = deferred());
        return { install, gates, park };
      }

      function fill(
        handler: Handler,
        park: (id: string) => Deferred
      ): { ids: string[]; results: Promise<unknown>[] } {
        const ids = Array.from({ length: MAX }, (_, i) => `q${i}`);
        for (const id of ids) park(id);
        const results = ids.map(
          (id) =>
            handler({}, installArgs({ installId: id })) as Promise<unknown>
        );
        return { ids, results };
      }

      it("rejects the 9th concurrent invoke without calling the installer", async () => {
        const { install, gates, park } = gatedInstaller();
        init({ install });
        const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);
        const { ids, results } = fill(handler, park);
        await flush();
        expect(install).toHaveBeenCalledTimes(1);

        await expect(
          handler({}, installArgs({ installId: "overflow" }))
        ).rejects.toThrow("Too many pending plugin operations");

        expect(install).toHaveBeenCalledTimes(1);
        expect(
          install.mock.calls.some(([a]) => a.installId === "overflow")
        ).toBe(false);
        expect(electronLog.warn).toHaveBeenCalledWith(
          `[plugins] ${ipcEvent.PLUGIN_MGMT_INSTALL} failed: Too many pending plugin operations`
        );

        for (const id of ids) gates[id].resolve(installed);
        await Promise.all(results);
        expect(install).toHaveBeenCalledTimes(MAX);
      });

      it("accepts a new invoke once one of the pending installs settles", async () => {
        const { install, gates, park } = gatedInstaller();
        init({ install });
        const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);
        const { ids, results } = fill(handler, park);
        await expect(
          handler({}, installArgs({ installId: "overflow" }))
        ).rejects.toThrow("Too many pending plugin operations");

        gates[ids[0]].resolve(installed);
        await results[0];

        const late = handler(
          {},
          installArgs({ installId: "late" })
        ) as Promise<unknown>;
        for (const id of ids.slice(1)) gates[id].resolve(installed);
        await Promise.all(results);
        await expect(late).resolves.toEqual(installed);
        expect(install).toHaveBeenLastCalledWith(
          installArgs({ installId: "late" }),
          undefined
        );
      });

      it("frees a slot when a pending install rejects", async () => {
        const { install, gates, park } = gatedInstaller();
        init({ install });
        const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);
        const { ids, results } = fill(handler, park);
        gates[ids[0]].reject(new Error("first exploded"));
        await expect(results[0]).rejects.toThrow("first exploded");

        const late = handler(
          {},
          installArgs({ installId: "late" })
        ) as Promise<unknown>;
        for (const id of ids.slice(1)) gates[id].resolve(installed);
        await Promise.allSettled(results);
        await expect(late).resolves.toEqual(installed);
      });
    });

    // Replacing the queue's tail cannot cancel entries already chained behind
    // an in-flight operation, so shutdown closes the queue and waits the
    // running one out instead: nothing may mutate the runtime once the caller
    // moves on to tearing it down.
    describe("shutdown", () => {
      it("rejects queued inspections and waits for the running one", async () => {
        const parked = deferred();
        const inspect = vi
          .fn<
            (args: PluginMgmtInspectArgs) => Promise<PluginMgmtInspectResult>
          >()
          .mockReturnValue(parked.promise as never);
        init({ inspect });
        const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSPECT);
        const { MAX_CONCURRENT_INSPECTS } =
          await import("../pluginManagementIPC");
        const args = { zipPath: "/a.zip", origin: "picker" };
        const all = Array.from(
          { length: MAX_CONCURRENT_INSPECTS + 2 },
          () => handler({}, args) as Promise<unknown>
        );
        const settled = all.map((p) =>
          p.then(
            () => "ok",
            () => "rejected"
          )
        );
        await flush();
        expect(inspect).toHaveBeenCalledTimes(MAX_CONCURRENT_INSPECTS);

        let shutdownResolved = false;
        const shutdown = shutdownPluginManagementIPC(ipcMain).then(() => {
          shutdownResolved = true;
        });
        await flush();
        expect(shutdownResolved).toBe(false);

        parked.resolve({ status: "valid", pluginId: "@a/b", version: "1" });
        await shutdown;
        expect(await Promise.all(settled)).toEqual([
          ...Array(MAX_CONCURRENT_INSPECTS).fill("ok"),
          "rejected",
          "rejected",
        ]);
        expect(inspect).toHaveBeenCalledTimes(MAX_CONCURRENT_INSPECTS);
      });

      it("drains the in-flight install and refuses the one queued behind it", async () => {
        const parked = deferred();
        const install = vi
          .fn<
            (args: PluginMgmtInstallArgs) => Promise<PluginMgmtInstallResult>
          >()
          .mockReturnValueOnce(parked.promise)
          .mockResolvedValue(installed);
        init({ install });
        const handler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);
        const running = handler(
          {},
          installArgs({ installId: "a" })
        ) as Promise<unknown>;
        const queued = handler(
          {},
          installArgs({ installId: "b" })
        ) as Promise<unknown>;
        await flush();
        expect(install).toHaveBeenCalledTimes(1);

        // Not awaited yet: the close happens synchronously, so the parked
        // install settles with the queue already closed behind it. The flag
        // proves shutdown really waits — resolving the parked install first
        // would let a shutdown that never drained pass too.
        let shutdownResolved = false;
        const shutdown = shutdownPluginManagementIPC(ipcMain).then(() => {
          shutdownResolved = true;
        });
        await flush();
        expect(shutdownResolved).toBe(false);

        parked.resolve(installed);
        await shutdown;
        expect(shutdownResolved).toBe(true);

        await expect(queued).rejects.toThrow(
          "Plugin operations are shutting down"
        );
        await expect(running).resolves.toEqual(installed);
        expect(install).toHaveBeenCalledTimes(1);
      });

      // The close outlives the handlers: re-registering them in the same
      // process does not reopen the queue, only a restart does.
      it("keeps refusing installs through handlers registered after shutdown", async () => {
        const parked = deferred();
        const install = vi
          .fn<
            (args: PluginMgmtInstallArgs) => Promise<PluginMgmtInstallResult>
          >()
          .mockReturnValueOnce(parked.promise)
          .mockResolvedValue(installed);
        init({ install });
        const running = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)(
          {},
          installArgs({ installId: "a" })
        ) as Promise<unknown>;
        await flush();

        const shutdown = shutdownPluginManagementIPC(ipcMain);
        parked.resolve(installed);
        await shutdown;
        await running;

        ipcMain = makeStubIpcMain();
        init({ install });
        await expect(
          handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)(
            {},
            installArgs({ installId: "refused" })
          )
        ).rejects.toThrow("Plugin operations are shutting down");
        expect(install).toHaveBeenCalledTimes(1);
      });

      it("warns and continues when the queue does not drain in time", async () => {
        const parked = deferred();
        const install = vi.fn(() => parked.promise);
        init({ install });
        const running = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)(
          {},
          installArgs({ installId: "stuck" })
        ) as Promise<unknown>;
        // Flushed on real timers so the install is genuinely in flight; fake
        // ones only cover the drain window the timeout is measured over.
        await flush();

        vi.useFakeTimers();
        try {
          const shutdown = shutdownPluginManagementIPC(ipcMain);
          await vi.advanceTimersByTimeAsync(35000);
          await shutdown;

          expect(electronLog.warn).toHaveBeenCalledWith(
            "[plugins] plugin operation queue did not drain within 35000 ms; continuing shutdown"
          );
          parked.resolve(installed);
          await running;
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });
});

describe("pluginManagementIPC failures", () => {
  it("propagates a runtime rejection and logs it", async () => {
    runtime.enable.mockRejectedValue(new Error("boom"));
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_ENABLE)({}, "@scope/plugin")
    ).rejects.toThrow("boom");
    expect(electronLog.warn).toHaveBeenCalledWith(
      `[plugins] ${ipcEvent.PLUGIN_MGMT_ENABLE} failed: boom`
    );
  });

  it("propagates an installer rejection and logs it", async () => {
    init({
      install: vi.fn().mockRejectedValue(new Error("Invalid plugin zip path")),
    });

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)({}, { zipPath: "nope" })
    ).rejects.toThrow("Invalid plugin zip path");
    expect(electronLog.warn).toHaveBeenCalledWith(
      `[plugins] ${ipcEvent.PLUGIN_MGMT_INSTALL} failed: Invalid plugin zip path`
    );
  });

  it("logs the channel when validation rejects", async () => {
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_UNINSTALL)({}, "")
    ).rejects.toThrow("Invalid plugin id");
    expect(electronLog.warn).toHaveBeenCalledWith(
      `[plugins] ${ipcEvent.PLUGIN_MGMT_UNINSTALL} failed: Invalid plugin id`
    );
  });
});

describe("PLUGIN_RENDERER_ERROR", () => {
  it("records a well-formed report for a known plugin", () => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ERROR, {
      pluginId: "@scope/plugin",
      stage: "register",
      message: "register() threw",
    });

    expect(runtime.recordRendererError).toHaveBeenCalledWith(
      "@scope/plugin",
      "register",
      "register() threw"
    );
  });

  // The renderer's own report is a console.warn, which never reaches the log
  // file; without this line a missing plugin surface left no trace in a log a
  // user can send us.
  it("logs a well-formed report with the plugin id, stage and message", () => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ERROR, {
      pluginId: "@scope/plugin",
      stage: "import",
      message: "Failed to fetch dynamically imported module",
    });

    expect(electronLog.warn).toHaveBeenCalledWith(
      "[plugins] renderer entry failed for @scope/plugin (import): " +
        "Failed to fetch dynamically imported module"
    );
  });

  it("ignores a report for an unknown plugin id", () => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ERROR, {
      pluginId: "@nope/plugin",
      stage: "import",
      message: "boom",
    });

    expect(runtime.recordRendererError).not.toHaveBeenCalled();
    expect(electronLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('unknown plugin "@nope/plugin"')
    );
  });

  it.each([
    ["a non-object payload", "not an object"],
    [
      "a non-string message",
      { pluginId: "@scope/plugin", stage: "import", message: 42 },
    ],
    [
      "an unknown stage",
      { pluginId: "@scope/plugin", stage: "activate", message: "x" },
    ],
    ["a missing pluginId", { stage: "import", message: "x" }],
    [
      "a NUL in the pluginId",
      { pluginId: "@scope/plu\0gin", stage: "import", message: "x" },
    ],
    [
      "a prototype-named stage",
      { pluginId: "@scope/plugin", stage: "toString", message: "x" },
    ],
  ])("ignores %s", (_label, payload) => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ERROR, payload);

    expect(runtime.recordRendererError).not.toHaveBeenCalled();
    expect(runtime.getInstalledManifest).not.toHaveBeenCalled();
  });

  it("truncates an oversized message to 2000 characters", () => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ERROR, {
      pluginId: "@scope/plugin",
      stage: "brand-check",
      message: "x".repeat(10_000),
    });

    const [, , message] = runtime.recordRendererError.mock.calls[0];
    expect(message).toHaveLength(2000);
  });

  it("is removed on shutdown", async () => {
    init();
    expect(listeners[ipcEvent.PLUGIN_RENDERER_ERROR]).toHaveLength(1);

    await shutdownPluginManagementIPC(ipcMain);

    expect(listeners[ipcEvent.PLUGIN_RENDERER_ERROR]).toEqual([]);
  });
});

describe("pluginManagementIPC link-dev", () => {
  const linked: PluginMgmtLinkDevResult = {
    status: "linked",
    pluginId: "@scope/plugin",
  };

  it("drops the renderer's argument and returns main's result", async () => {
    const linkDev = vi.fn(async (): Promise<PluginMgmtLinkDevResult> => linked);
    init({ linkDev });

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_LINK_DEV)({}, "/some/renderer/path")
    ).resolves.toEqual(linked);
    // Main opens its own dialog, so the renderer's path is never even read;
    // only the sender travels, and this event carries none.
    expect(linkDev).toHaveBeenCalledWith(undefined);
  });

  it("forwards the invoking sender so the dialog can be parented", async () => {
    const linkDev = vi.fn(async (): Promise<PluginMgmtLinkDevResult> => linked);
    init({ linkDev });
    const sender = {};

    await handlerFor(ipcEvent.PLUGIN_MGMT_LINK_DEV)(
      { sender },
      "/some/renderer/path"
    );

    expect(linkDev).toHaveBeenCalledWith(sender);
  });

  it("hands the sender to the real link flow by default", async () => {
    linkDevModule.linkDevFolder.mockResolvedValue(linked);
    init();
    const sender = {};

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_LINK_DEV)({ sender })
    ).resolves.toEqual(linked);

    expect(linkDevModule.linkDevFolder).toHaveBeenCalledWith(
      runtime,
      expect.objectContaining({ sender })
    );
  });

  it("passes a cancellation through without touching the runtime", async () => {
    const linkDev = vi.fn(
      async (): Promise<PluginMgmtLinkDevResult> => ({ status: "canceled" })
    );
    init({ linkDev });

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_LINK_DEV)({})
    ).resolves.toEqual({ status: "canceled" });
    expect(runtime.linkDevDirectory).not.toHaveBeenCalled();
  });

  it("propagates a link failure and logs it", async () => {
    init({
      linkDev: vi.fn().mockRejectedValue(new Error("Invalid plugin folder")),
    });

    await expect(handlerFor(ipcEvent.PLUGIN_MGMT_LINK_DEV)({})).rejects.toThrow(
      "Invalid plugin folder"
    );
    expect(electronLog.warn).toHaveBeenCalledWith(
      `[plugins] ${ipcEvent.PLUGIN_MGMT_LINK_DEV} failed: Invalid plugin folder`
    );
  });
});

describe("pluginManagementIPC unlink-dev", () => {
  it("forwards the id to runtime.unlinkDev", async () => {
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_UNLINK_DEV)({}, "@scope/plugin")
    ).resolves.toBeUndefined();
    expect(runtime.unlinkDev).toHaveBeenCalledWith("@scope/plugin");
  });

  const rejected: [string, unknown][] = [
    ["an empty string", ""],
    ["a non-string", { id: "@scope/plugin" }],
    ["an id containing NUL", "a\0b"],
    ["an over-long id", "a".repeat(257)],
  ];

  it.each(rejected)("rejects %s", async (_label, arg) => {
    init();

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_UNLINK_DEV)({}, arg)
    ).rejects.toThrow("Invalid plugin id");
    expect(runtime.unlinkDev).not.toHaveBeenCalled();
  });

  // Unlink retires a plugin the installer may be replacing: both run on the
  // one queue so neither sees a half-torn-down folder.
  it("waits for a pending install before unlinking", async () => {
    const parked = deferred();
    const install = vi.fn(() => parked.promise);
    init({ install });

    const installResult = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)(
      {},
      { zipPath: "/tmp/plugin.zip", origin: "picker", installId: "a" }
    ) as Promise<unknown>;
    const unlinked = handlerFor(ipcEvent.PLUGIN_MGMT_UNLINK_DEV)(
      {},
      "@scope/plugin"
    ) as Promise<unknown>;
    await flush();

    expect(install).toHaveBeenCalledTimes(1);
    expect(runtime.unlinkDev).not.toHaveBeenCalled();

    parked.resolve({ status: "installed", pluginId: "@scope/plugin" });
    await installResult;
    await unlinked;

    expect(runtime.unlinkDev).toHaveBeenCalledWith("@scope/plugin");
  });
});

// Enable, disable and uninstall touch the same registry rows and folders the
// installer does, so they share its queue: an uninstall that retired a plugin
// mid-install would leave the install reporting `installed` for a row and
// directory that no longer exist.
describe("pluginManagementIPC lifecycle serialisation", () => {
  const installed: PluginMgmtInstallResult = {
    status: "installed",
    pluginId: "@scope/plugin",
  };

  function installArgs(installId = "a"): PluginMgmtInstallArgs {
    return { zipPath: "/tmp/plugin.zip", origin: "picker", installId };
  }

  it("runs an uninstall only after a pending install settles", async () => {
    const parked = deferred();
    const install = vi.fn(() => parked.promise);
    init({ install });

    const installResult = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)(
      {},
      installArgs()
    ) as Promise<unknown>;
    const uninstalled = handlerFor(ipcEvent.PLUGIN_MGMT_UNINSTALL)(
      {},
      "@scope/plugin"
    ) as Promise<unknown>;
    await flush();

    expect(install).toHaveBeenCalledTimes(1);
    expect(runtime.uninstall).not.toHaveBeenCalled();

    parked.resolve(installed);
    await expect(installResult).resolves.toEqual(installed);
    await uninstalled;

    expect(runtime.uninstall).toHaveBeenCalledTimes(1);
    expect(runtime.uninstall).toHaveBeenCalledWith("@scope/plugin");
  });

  it("runs enable and disable behind a pending install, in invoke order", async () => {
    const parked = deferred();
    const install = vi.fn(() => parked.promise);
    const order: string[] = [];
    runtime.enable.mockImplementation(async () => {
      order.push("enable");
    });
    runtime.disable.mockImplementation(async () => {
      order.push("disable");
    });
    init({ install });

    const installResult = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL)(
      {},
      installArgs()
    ) as Promise<unknown>;
    const enabled = handlerFor(ipcEvent.PLUGIN_MGMT_ENABLE)(
      {},
      "@scope/plugin"
    ) as Promise<unknown>;
    const disabled = handlerFor(ipcEvent.PLUGIN_MGMT_DISABLE)(
      {},
      "@scope/plugin"
    ) as Promise<unknown>;
    await flush();

    expect(order).toEqual([]);

    parked.resolve(installed);
    await installResult;
    await Promise.all([enabled, disabled]);

    expect(order).toEqual(["enable", "disable"]);
  });

  // The shape check runs before the enqueue, so a malformed id cannot spend a
  // slot: with the queue full, a valid id hits the bound and a bad one does not.
  it("rejects a malformed id without taking a queue slot", async () => {
    const gates: Record<string, Deferred> = Object.create(null);
    const install = vi.fn(
      (args: PluginMgmtInstallArgs) => gates[args.installId].promise
    );
    init({ install });
    const installHandler = handlerFor(ipcEvent.PLUGIN_MGMT_INSTALL);
    const ids = Array.from({ length: 8 }, (_, i) => `q${i}`);
    for (const id of ids) gates[id] = deferred();
    const results = ids.map(
      (id) => installHandler({}, installArgs(id)) as Promise<unknown>
    );

    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_ENABLE)({}, "@scope/plugin")
    ).rejects.toThrow("Too many pending plugin operations");
    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_ENABLE)({}, "")
    ).rejects.toThrow("Invalid plugin id");
    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_DISABLE)({}, "a\0b")
    ).rejects.toThrow("Invalid plugin id");
    await expect(
      handlerFor(ipcEvent.PLUGIN_MGMT_UNINSTALL)({}, undefined)
    ).rejects.toThrow("Invalid plugin id");

    expect(runtime.enable).not.toHaveBeenCalled();
    expect(runtime.disable).not.toHaveBeenCalled();
    expect(runtime.uninstall).not.toHaveBeenCalled();

    for (const id of ids) gates[id].resolve(installed);
    await Promise.all(results);
  });
});

describe("PLUGIN_RENDERER_ENTRY_REGISTERED", () => {
  const MALFORMED =
    "[plugins] PLUGIN_RENDERER_ENTRY_REGISTERED rejected: malformed payload";

  it("marks the renderer live for a known plugin", () => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED, {
      pluginId: "@scope/plugin",
      generation: 3,
    });

    expect(runtime.markRendererLive).toHaveBeenCalledWith("@scope/plugin", 3);
  });

  it.each([
    ["null", null],
    ["a non-object payload", "string"],
    ["an empty object", {}],
    ["a missing generation", { pluginId: "@scope/plugin" }],
    ["an empty pluginId", { pluginId: "", generation: 1 }],
    ["a NUL in the pluginId", { pluginId: "a\0b", generation: 1 }],
    ["an over-long pluginId", { pluginId: "x".repeat(257), generation: 1 }],
    ["a zero generation", { pluginId: "@scope/plugin", generation: 0 }],
    ["a negative generation", { pluginId: "@scope/plugin", generation: -1 }],
    ["a fractional generation", { pluginId: "@scope/plugin", generation: 1.5 }],
    ["a string generation", { pluginId: "@scope/plugin", generation: "1" }],
    [
      "an unsafe-integer generation",
      { pluginId: "@scope/plugin", generation: Number.MAX_SAFE_INTEGER + 1 },
    ],
  ])("ignores %s", (_label, payload) => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED, payload);

    expect(runtime.markRendererLive).not.toHaveBeenCalled();
    expect(runtime.getInstalledManifest).not.toHaveBeenCalled();
    expect(electronLog.warn).toHaveBeenCalledWith(MALFORMED);
  });

  it("ignores an ack for an unknown plugin id", () => {
    init();

    sendOn(ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED, {
      pluginId: "@other/one",
      generation: 1,
    });

    expect(runtime.markRendererLive).not.toHaveBeenCalled();
    expect(electronLog.warn).toHaveBeenCalledWith(
      expect.stringContaining('ignored for unknown plugin "@other/one"')
    );
  });

  // The stub drops a listener by identity, so an empty list is proof that
  // shutdown passed back the very function it registered.
  it("is removed on shutdown", async () => {
    init();
    expect(listeners[ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED]).toHaveLength(
      1
    );

    await shutdownPluginManagementIPC(ipcMain);

    expect(listeners[ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED]).toEqual([]);
  });
});
