// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ipcEvent } from "@shared/ipcEvents";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MainPluginRuntime } from "../MainPluginRuntime";
import { getPluginResolvedPath } from "../pluginManager";

import type { MainPluginRuntimeDeps } from "../MainPluginRuntime";
import type { RegisteredPlugin } from "../pluginLoader";
import type { ValidPlugin } from "../pluginManager/state";

vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: fns, ...fns };
});

vi.mock("electron", () => ({
  MessageChannelMain: class {
    port1 = { on: vi.fn(), off: vi.fn(), close: vi.fn() };
    port2 = { close: vi.fn() };
  },
  app: {
    getVersion: () => "1.0.0",
    getPath: () => "/tmp",
    isPackaged: false,
  },
}));

// Stub discovery so start() doesn't need real plugins on disk.
vi.mock("../pluginDiscovery", () => ({
  discoverPlugins: () => [],
  userRoot: () => "/nonexistent/plugins-root",
}));

// Stub the plugin registry repo so start() doesn't need a real database.
vi.mock("../pluginRegistryRepo", () => ({
  upsertPlugin: vi.fn(),
  markErrored: vi.fn(),
  markMissing: vi.fn(),
  getAll: () => [],
  getById: () => null,
  setUserDisabled: vi.fn(),
  deletePlugin: vi.fn(),
}));

type IpcOnHandler = (...args: unknown[]) => void;
type IpcHandleHandler = (event: unknown, ...args: unknown[]) => unknown;

interface FakeIpcMain {
  handle: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  removeHandler: ReturnType<typeof vi.fn>;
  removeAllListeners: ReturnType<typeof vi.fn>;
  listeners: Record<string, IpcOnHandler[]>;
  handlers: Record<string, IpcHandleHandler>;
}

function makeFakeIpcMain(): FakeIpcMain {
  const listeners: Record<string, IpcOnHandler[]> = {};
  const handlers: Record<string, IpcHandleHandler> = {};
  return {
    handle: vi.fn((ch: string, fn: IpcHandleHandler) => {
      handlers[ch] = fn;
    }),
    on: vi.fn((ch: string, fn: IpcOnHandler) => {
      (listeners[ch] ??= []).push(fn);
    }),
    off: vi.fn(),
    removeListener: vi.fn(),
    removeHandler: vi.fn((ch: string) => {
      delete handlers[ch];
    }),
    removeAllListeners: vi.fn(),
    listeners,
    handlers,
  };
}

function makeDeps(
  ipcMain?: FakeIpcMain
): MainPluginRuntimeDeps & { ipcMain: FakeIpcMain } {
  const ipc = ipcMain ?? makeFakeIpcMain();
  return {
    ipcMain: ipc as unknown as Electron.IpcMain,
    getWebContents: () => [],
    getCurrentRepository: () => null,
  } as MainPluginRuntimeDeps & { ipcMain: FakeIpcMain };
}

// Injects a fake RegisteredPlugin into the runtime's registered map so
// activate() can proceed to Phase B without needing a real file on disk.
// Phase B will still fail (the fake module's activate throws), but the
// epoch and announce broadcast will be set — which is what the scaffold
// tests verify.
function injectFakeRegistered(
  runtime: MainPluginRuntime,
  entry: ValidPlugin
): void {
  const registered: RegisteredPlugin = {
    manifest: entry.manifest,
    pluginPath: entry.path,
    source: entry.source,
    bridge: {
      pluginId: entry.id,
      dispose: vi.fn(),
      log: {} as never,
      commands: {} as never,
      events: {} as never,
      data: {} as never,
    },
    entryShape: "main-entry",
    eagerActivation: false,
    setChannel: () => {},
    _resolved: {
      shape: "main-entry",
      entry: {
        register: () => undefined,
        activate: () => {
          throw new Error("fake-module: no real file");
        },
        deactivate: () => {},
      },
    },
  };
  (
    runtime as unknown as { registered: Record<string, RegisteredPlugin> }
  ).registered[entry.id] = registered;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("MainPluginRuntime (scaffold)", () => {
  it("instantiates with typed deps and exposes typed fields", () => {
    const runtime = new MainPluginRuntime(makeDeps());

    expect(runtime).toBeInstanceOf(MainPluginRuntime);
    expect(runtime.active).toEqual({});
    expect(runtime.activating).toEqual({});
    expect(runtime.validPlugins).toEqual([]);
    expect(runtime.pluginPathIndex).toEqual({});
    expect(runtime.ports).toEqual({});
    expect(runtime.initMs).toBeNull();
    expect(runtime.bridgeServer).toBeNull();
    expect(runtime.hostCommandClient).toBeNull();
    expect(runtime.isStarted()).toBe(false);
  });

  it("broadcast skips destroyed renderers and fans out to live ones", () => {
    const liveSend = vi.fn();
    const destroyedSend = vi.fn();
    const runtime = new MainPluginRuntime({
      ...makeDeps(),
      getWebContents: () =>
        [
          { send: liveSend, isDestroyed: () => false },
          { send: destroyedSend, isDestroyed: () => true },
        ] as unknown as Electron.WebContents[],
    });

    runtime.broadcast("test:channel", { id: 7 });

    expect(liveSend).toHaveBeenCalledWith("test:channel", { id: 7 });
    expect(destroyedSend).not.toHaveBeenCalled();
  });

  it("broadcast swallows disposed-frame errors during quit", () => {
    const disposedSend = vi.fn(() => {
      throw new Error(
        "Render frame was disposed before WebFrameMain could be accessed"
      );
    });
    const liveSend = vi.fn();
    const runtime = new MainPluginRuntime({
      ...makeDeps(),
      getWebContents: () =>
        [
          { send: disposedSend, isDestroyed: () => false },
          { send: liveSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
    });

    // Should not throw — the disposed-frame error is swallowed.
    runtime.broadcast("test:channel", { data: 1 });

    expect(disposedSend).toHaveBeenCalled();
    // The second (live) renderer still receives the broadcast.
    expect(liveSend).toHaveBeenCalledWith("test:channel", { data: 1 });
  });

  it("broadcast re-throws non-disposed-frame errors", () => {
    const brokenSend = vi.fn(() => {
      throw new Error("Some other IPC failure");
    });
    const runtime = new MainPluginRuntime({
      ...makeDeps(),
      getWebContents: () =>
        [
          { send: brokenSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
    });

    expect(() => runtime.broadcast("test:channel", { data: 1 })).toThrow(
      "Some other IPC failure"
    );
  });

  it("broadcastInstallProgress fans out on PLUGIN_MGMT_INSTALL_PROGRESS, skipping destroyed renderers", () => {
    const firstSend = vi.fn();
    const secondSend = vi.fn();
    const destroyedSend = vi.fn();
    const runtime = new MainPluginRuntime({
      ...makeDeps(),
      getWebContents: () =>
        [
          { send: firstSend, isDestroyed: () => false },
          { send: destroyedSend, isDestroyed: () => true },
          { send: secondSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
    });
    const payload = {
      installId: "install-1",
      phase: "extracting" as const,
      percent: 42,
    };

    runtime.broadcastInstallProgress(payload);

    expect(firstSend).toHaveBeenCalledExactlyOnceWith(
      ipcEvent.PLUGIN_MGMT_INSTALL_PROGRESS,
      payload
    );
    expect(secondSend).toHaveBeenCalledExactlyOnceWith(
      ipcEvent.PLUGIN_MGMT_INSTALL_PROGRESS,
      payload
    );
    expect(destroyedSend).not.toHaveBeenCalled();
  });

  it("activate/deactivate are no-ops for unknown plugin ids", async () => {
    const runtime = new MainPluginRuntime(makeDeps());
    await expect(runtime.activate("unknown")).resolves.toBeUndefined();
    await expect(runtime.deactivate("unknown")).resolves.toBeUndefined();
  });

  it("shutdown is a no-op when start() never ran", async () => {
    const runtime = new MainPluginRuntime(makeDeps());
    await expect(runtime.shutdown()).resolves.toBeUndefined();
  });
});

describe("MainPluginRuntime — PLUGIN_ACCESS_ANNOUNCE", () => {
  it("activate broadcasts PLUGIN_ACCESS_ANNOUNCE before activatePlugin", async () => {
    // Track broadcast order to verify announce precedes activation.
    const broadcastLog: { channel: string; payload: unknown }[] = [];
    const liveSend = vi.fn((channel: string, payload: unknown) => {
      broadcastLog.push({ channel, payload });
    });
    const deps = makeDeps();
    const runtime = new MainPluginRuntime({
      ...deps,
      ipcMain: deps.ipcMain as unknown as Electron.IpcMain,
      getWebContents: () =>
        [
          { send: liveSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
      getCurrentRepository: () => null,
    });

    const entry: ValidPlugin = {
      id: "@test/announce",
      manifest: {
        id: "@test/announce",
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    // Inject a fake Phase A record so activate() proceeds to Phase B
    // (which will fail — no real module — but the announce broadcast
    // and epoch will be set before the failure).
    injectFakeRegistered(runtime, entry);

    // activate() will fail at Phase B (fake module throws), but the
    // announce broadcast should have been sent before the activation attempt.
    await runtime.activate("@test/announce");

    const announceIdx = broadcastLog.findIndex(
      (e) => e.channel === ipcEvent.PLUGIN_ACCESS_ANNOUNCE
    );
    expect(announceIdx).toBeGreaterThanOrEqual(0);

    const announcePayload = broadcastLog[announceIdx].payload as {
      pluginId: string;
      access: readonly string[];
      epoch: number;
    };
    expect(announcePayload.pluginId).toBe("@test/announce");
    expect(announcePayload.access).toEqual(["data:some.label"]);
    expect(announcePayload.epoch).toBe(1);

    // PLUGIN_ACTIVATED should NOT appear (load failed).
    const activatedIdx = broadcastLog.findIndex(
      (e) => e.channel === ipcEvent.PLUGIN_ACTIVATED
    );
    expect(activatedIdx).toBe(-1);

    // PLUGIN_ACCESS_ANNOUNCE must come before any PLUGIN_DEACTIVATED
    // (cleanup broadcast for the failed load).
    const deactivatedIdx = broadcastLog.findIndex(
      (e) => e.channel === ipcEvent.PLUGIN_DEACTIVATED
    );
    if (deactivatedIdx >= 0) {
      expect(announceIdx).toBeLessThan(deactivatedIdx);
    }

    await runtime.shutdown();
  });

  it("activation failure broadcasts PLUGIN_DEACTIVATED and resets readiness", async () => {
    const broadcastLog: { channel: string; payload: unknown }[] = [];
    const liveSend = vi.fn((channel: string, payload: unknown) => {
      broadcastLog.push({ channel, payload });
    });
    const deps = makeDeps();
    deps.mainWindow = {
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        id: 1,
      },
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    const runtime = new MainPluginRuntime({
      ...deps,
      ipcMain: deps.ipcMain as unknown as Electron.IpcMain,
      getWebContents: () =>
        [
          { send: liveSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
      getCurrentRepository: () => null,
    });

    const entry: ValidPlugin = {
      id: "@test/fail-cleanup",
      manifest: {
        id: "@test/fail-cleanup",
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/nonexistent",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);

    const resetSpy = vi.fn();
    runtime.mainStoreClient!.resetPluginReady = resetSpy;

    await runtime.activate("@test/fail-cleanup");

    // PLUGIN_DEACTIVATED should have been broadcast for cleanup.
    const deactivated = broadcastLog.find(
      (e) => e.channel === ipcEvent.PLUGIN_DEACTIVATED
    );
    expect(deactivated).toBeDefined();
    expect((deactivated!.payload as { pluginId: string }).pluginId).toBe(
      "@test/fail-cleanup"
    );

    // resetPluginReady should have been called.
    expect(resetSpy).toHaveBeenCalledWith("@test/fail-cleanup");

    // Phase reverts to loaded after failed activation — the gate survives
    // (authorization state, valid for the plugin's installed lifetime).
    expect(runtime.getPhase("@test/fail-cleanup")).toBe("loaded");

    await runtime.shutdown();
  });
});

describe("MainPluginRuntime — PLUGIN_ACTIVATED_ACK wiring", () => {
  it("registers a PLUGIN_ACTIVATED_ACK listener during start()", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const ackCalls = (
      deps.ipcMain.on as ReturnType<typeof vi.fn>
    ).mock.calls.filter(
      (c: unknown[]) => c[0] === ipcEvent.PLUGIN_ACTIVATED_ACK
    );
    expect(ackCalls).toHaveLength(1);

    await runtime.shutdown();
  });

  it("PLUGIN_ACTIVATED_ACK for a known plugin with matching epoch calls markPluginReady", async () => {
    const deps = makeDeps();
    // Provide a mainWindow so attachMainStoreClient runs.
    deps.mainWindow = {
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        id: 1,
      },
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    const runtime = new MainPluginRuntime(deps);

    // Inject a valid plugin so the ack handler recognizes it.
    const entry: ValidPlugin = {
      id: "@test/known",
      manifest: {
        id: "@test/known",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    const markSpy = vi.fn();
    runtime.mainStoreClient!.markPluginReady = markSpy;

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);

    // Trigger an activation so the epoch is set (will fail at Phase B).
    await runtime.activate("@test/known");
    const epoch = runtime.getActivationEpoch("@test/known");

    // Simulate the ack IPC with matching epoch.
    const ackHandlers =
      deps.ipcMain.listeners[ipcEvent.PLUGIN_ACTIVATED_ACK] ?? [];
    expect(ackHandlers).toHaveLength(1);
    ackHandlers[0]({}, { pluginId: "@test/known", epoch });

    expect(markSpy).toHaveBeenCalledWith("@test/known");

    await runtime.shutdown();
  });

  it("PLUGIN_ACTIVATED_ACK for unknown pluginId is ignored with log.warn", async () => {
    const log = await import("electron-log");
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const ackHandlers =
      deps.ipcMain.listeners[ipcEvent.PLUGIN_ACTIVATED_ACK] ?? [];
    ackHandlers[0]({}, { pluginId: "@test/unknown" });

    expect(log.default.warn).toHaveBeenCalledWith(
      expect.stringContaining("@test/unknown")
    );

    await runtime.shutdown();
  });

  // A renderer reload empties the renderer's reverse-subscription table but
  // mints no new mirrors, so every ack must re-drive. Re-driving repeatedly
  // is safe only because redrive() re-sends each live mirror's EXISTING subId
  // rather than opening a second subscription — asserted below.
  it("re-drives mirror subscriptions on every renderer-ready ack, not just the first", async () => {
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const base = makeDeps();
    const deps = {
      ...base,
      getWebContents: () =>
        [
          {
            send: (channel: string, payload: unknown) => {
              sent.push({ channel, payload });
            },
            isDestroyed: () => false,
          },
        ] as unknown as Electron.WebContents[],
    };
    const runtime = new MainPluginRuntime(deps);

    const entry: ValidPlugin = {
      id: "@test/redrive",
      manifest: {
        id: "@test/redrive",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],
        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.validPlugins.push(entry);

    await runtime.start();
    injectFakeRegistered(runtime, entry);
    // Sets the activation epoch the ack must match (Phase B then fails on
    // the fake module, which this test does not depend on).
    await runtime.activate(entry.id);
    const epoch = runtime.getActivationEpoch(entry.id);

    // A main-side plugin subscribes to a renderer-owned key: the mirror
    // sends rdata-subscribe immediately, which is dropped when no renderer
    // is listening.
    const received: unknown[] = [];
    runtime.dataMirror!.on(entry.id, "plugin:@test/other/key", (v) => {
      received.push(v);
    });

    type Frame = { kind: string; subId: string; key: string };
    function subscribeFrames(): Frame[] {
      return sent
        .filter((s) => s.channel === ipcEvent.PLUGIN_MESSAGE_TO_RENDERER)
        .map((s) => (s.payload as { message: Frame }).message)
        .filter((m) => m.kind === "rdata-subscribe");
    }

    expect(subscribeFrames()).toHaveLength(1);
    const subId = subscribeFrames()[0].subId;

    const ackHandlers =
      deps.ipcMain.listeners[ipcEvent.PLUGIN_ACTIVATED_ACK] ?? [];
    expect(ackHandlers).toHaveLength(1);

    // First renderer-ready ack.
    ackHandlers[0]({}, { pluginId: entry.id, epoch });
    expect(subscribeFrames()).toHaveLength(2);

    // Second ack — a reloaded renderer announcing readiness again.
    ackHandlers[0]({}, { pluginId: entry.id, epoch });
    const frames = subscribeFrames();
    expect(frames).toHaveLength(3);
    expect(frames.map((m) => m.subId)).toEqual([subId, subId, subId]);

    // And the subscription is still live after the second redrive: the
    // renderer's reply on that subId reaches the main-side subscriber.
    runtime.dataMirror!.handleSubNext(entry.id, subId, 7);
    expect(received).toEqual([7]);

    await runtime.shutdown();
  });

  it("shutdown removes the PLUGIN_ACTIVATED_ACK listener", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();
    await runtime.shutdown();

    expect(deps.ipcMain.removeAllListeners).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_ACTIVATED_ACK
    );
  });
});

describe("MainPluginRuntime — PLUGIN_GET_INITIAL_STATE announcedPlugins", () => {
  it("initial-state includes activating-but-not-active plugin in announcedPlugins", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    // Simulate a plugin mid-activation: gate minted, phase set to
    // "activating", but not yet in `this.active`. The phase is the
    // authoritative signal — gate presence alone is not sufficient.
    const { makeLoggingGate } = await import("../makeLoggingGate");
    const gate = makeLoggingGate("@test/loading", ["data:some.label"]);
    (runtime as unknown as { gates: Record<string, unknown> }).gates[
      "@test/loading"
    ] = gate;
    (runtime as unknown as { phases: Record<string, string> }).phases[
      "@test/loading"
    ] = "activating";
    runtime.addValidPlugin({
      id: "@test/loading",
      manifest: {
        id: "@test/loading",
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    });

    // Also add a fully active plugin for contrast.
    runtime.active["@test/active"] = {
      manifest: {
        id: "@test/active",
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:other"],

        trust: "unsigned",
      },
      pluginPath: "/fake/active",
      source: "dev",
      bridge: {
        pluginId: "@test/active",
        dispose: () => {},
        log: {} as never,
        commands: {} as never,
        events: {} as never,
        data: {} as never,
      },
      entryShape: "main-entry",
      eagerActivation: false,
      deactivate: () => {},
    } as never;
    (runtime as unknown as { gates: Record<string, unknown> }).gates[
      "@test/active"
    ] = makeLoggingGate("@test/active", ["data:other"]);

    const handler = deps.ipcMain.handlers[ipcEvent.PLUGIN_GET_INITIAL_STATE];
    expect(handler).toBeDefined();
    const result = handler({}) as {
      activePlugins: {
        pluginId: string;
        version: string;
        source: string;
      }[];
      announcedPlugins: { pluginId: string; access: readonly string[] }[];
    };

    // @test/loading should be in announcedPlugins, NOT in activePlugins.
    expect(result.announcedPlugins).toEqual([
      { pluginId: "@test/loading", access: ["data:some.label"], epoch: 0 },
    ]);
    const activeIds = result.activePlugins.map((p) => p.pluginId);
    expect(activeIds).toContain("@test/active");
    expect(activeIds).not.toContain("@test/loading");

    // version and source are threaded from the manifest/context.
    const activeEntry = result.activePlugins.find(
      (p) => p.pluginId === "@test/active"
    );
    expect(activeEntry!.version).toBe("0.1.0");
    expect(activeEntry!.source).toBe("dev");

    await runtime.shutdown();
  });
});

describe("MainPluginRuntime — PLUGIN_GET_INITIAL_STATE installedPlugins", () => {
  it("installedPlugins lists every discovered plugin regardless of activation state", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    // Add a dormant plugin (never activated).
    runtime.addValidPlugin({
      id: "@test/dormant",
      manifest: {
        id: "@test/dormant",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/dormant",
    });

    // Add an active plugin for contrast.
    runtime.active["@test/active-installed"] = {
      manifest: {
        id: "@test/active-installed",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      pluginPath: "/fake/active",
      context: {
        pluginId: "@test/active-installed",
        pluginVersion: "1.0.0",
        pluginPath: "/fake/active",
        pluginDataPath: "/fake/active/data",
        source: "dev",
        subscriptions: [],
        register: () => ({ dispose: () => {} }),
      },
      bridge: {
        pluginId: "@test/active-installed",
        dispose: () => {},
        log: {} as never,
        commands: {} as never,
        events: {} as never,
        data: {} as never,
      },
      module: { activate: () => {} },
    } as never;
    runtime.addValidPlugin({
      id: "@test/active-installed",
      manifest: {
        id: "@test/active-installed",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/active",
    });

    const handler = deps.ipcMain.handlers[ipcEvent.PLUGIN_GET_INITIAL_STATE];
    const result = handler({}) as {
      installedPlugins: {
        pluginId: string;
        access: readonly string[];
        renderer?: string;
      }[];
    };

    const installedIds = result.installedPlugins.map((p) => p.pluginId);
    expect(installedIds).toContain("@test/dormant");
    expect(installedIds).toContain("@test/active-installed");

    await runtime.shutdown();
  });

  it("installedPlugins includes renderer field when manifest declares it", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    runtime.addValidPlugin({
      id: "@test/with-renderer",
      manifest: {
        id: "@test/with-renderer",
        main: "dist/main.js",
        version: "0.1.0",
        renderer: "dist/renderer.js",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/with-renderer",
    });

    const handler = deps.ipcMain.handlers[ipcEvent.PLUGIN_GET_INITIAL_STATE];
    const result = handler({}) as {
      installedPlugins: {
        pluginId: string;
        access: readonly string[];
        renderer?: string;
      }[];
    };

    const entry = result.installedPlugins.find(
      (p) => p.pluginId === "@test/with-renderer"
    );
    expect(entry).toBeDefined();
    expect(entry!.renderer).toBe("dist/renderer.js");

    await runtime.shutdown();
  });

  it("installedPlugins omits renderer key when manifest does not declare it", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    runtime.addValidPlugin({
      id: "@test/no-renderer",
      manifest: {
        id: "@test/no-renderer",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/no-renderer",
    });

    const handler = deps.ipcMain.handlers[ipcEvent.PLUGIN_GET_INITIAL_STATE];
    const result = handler({}) as {
      installedPlugins: {
        pluginId: string;
        access: readonly string[];
        renderer?: string;
      }[];
    };

    const entry = result.installedPlugins.find(
      (p) => p.pluginId === "@test/no-renderer"
    );
    expect(entry).toBeDefined();
    // Use 'in' operator to verify the key is not present at all.
    expect("renderer" in entry!).toBe(false);

    await runtime.shutdown();
  });

  it("pre-existing snapshot fields remain unchanged", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    runtime.addValidPlugin({
      id: "@test/snapshot-check",
      manifest: {
        id: "@test/snapshot-check",
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:test"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/snapshot-check",
    });

    const handler = deps.ipcMain.handlers[ipcEvent.PLUGIN_GET_INITIAL_STATE];
    const result = handler({}) as {
      activePlugins: { pluginId: string }[];
      announcedPlugins: { pluginId: string }[];
      pluginPaths: Record<string, string>;
      installedPlugins: {
        pluginId: string;
        access: readonly string[];
        renderer?: string;
      }[];
    };

    // Verify all expected fields exist.
    expect(result).toHaveProperty("activePlugins");
    expect(result).toHaveProperty("announcedPlugins");
    expect(result).toHaveProperty("pluginPaths");
    expect(result).toHaveProperty("installedPlugins");

    // Verify they are the correct types.
    expect(Array.isArray(result.activePlugins)).toBe(true);
    expect(Array.isArray(result.announcedPlugins)).toBe(true);
    expect(typeof result.pluginPaths).toBe("object");
    expect(Array.isArray(result.installedPlugins)).toBe(true);

    await runtime.shutdown();
  });
});

describe("MainPluginRuntime — deactivate vs in-flight activation", () => {
  it("deactivate awaits in-flight activation then tears down", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const entry: ValidPlugin = {
      id: "@test/slow",
      manifest: {
        id: "@test/slow",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/slow",
    };
    runtime.addValidPlugin(entry);

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);

    // Start activation — it will fail at Phase B (fake module throws).
    const activatePromise = runtime.activate("@test/slow");

    // The gate should exist during activation.
    expect(runtime.getGate("@test/slow")).not.toBeNull();

    // Start deactivation while activation is in flight.
    const deactivatePromise = runtime.deactivate("@test/slow");

    // Gate should still exist — deactivate must not delete it mid-load.
    expect(runtime.getGate("@test/slow")).not.toBeNull();

    // Let activation settle (it will fail because no real plugin file).
    await activatePromise;

    // Now deactivation should also settle.
    await deactivatePromise;

    // After both settle, the plugin should be fully cleaned up.
    // Phase reverts to loaded — the gate survives (authorization state).
    expect(runtime.getPhase("@test/slow")).toBe("loaded");
    expect(runtime.active["@test/slow"]).toBeUndefined();

    await runtime.shutdown();
  });

  it("shutdown inherits the deactivate guard via deactivate()", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const entry: ValidPlugin = {
      id: "@test/shutdown-race",
      manifest: {
        id: "@test/shutdown-race",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/shutdown-race",
    };
    runtime.addValidPlugin(entry);

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);

    // Start activation (will fail at Phase B — fake module throws).
    const activatePromise = runtime.activate("@test/shutdown-race");

    // Shutdown while activation is in flight — should not throw.
    const shutdownPromise = runtime.shutdown();

    await activatePromise;
    await shutdownPromise;

    // `dead` is terminal: setPhase() refuses to overwrite it, so the
    // late-settling activation-failure path cannot resurrect the plugin.
    // Gate is null because shutdown clears all gates.
    expect(runtime.getPhase("@test/shutdown-race")).toBe("dead");
    expect(runtime.getGate("@test/shutdown-race")).toBeNull();
  });
});

describe("MainPluginRuntime — load-failure cleanup parity", () => {
  it("failed activate cleans up channel registries (no leaked domains/subs)", async () => {
    const broadcastLog: { channel: string; payload: unknown }[] = [];
    const liveSend = vi.fn((channel: string, payload: unknown) => {
      broadcastLog.push({ channel, payload });
    });
    const deps = makeDeps();
    deps.mainWindow = {
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        id: 1,
      },
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    const runtime = new MainPluginRuntime({
      ...deps,
      ipcMain: deps.ipcMain as unknown as Electron.IpcMain,
      getWebContents: () =>
        [
          { send: liveSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
      getCurrentRepository: () => null,
    });

    const entry: ValidPlugin = {
      id: "@test/fail-cleanup-channel",
      manifest: {
        id: "@test/fail-cleanup-channel",
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/nonexistent-channel",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);
    await runtime.activate("@test/fail-cleanup-channel");

    // Plugin should not be active (load failed).
    expect(runtime.active["@test/fail-cleanup-channel"]).toBeUndefined();
    // Phase reverts to loaded — the gate survives (authorization state).
    expect(runtime.getPhase("@test/fail-cleanup-channel")).toBe("loaded");

    // PLUGIN_DEACTIVATED should have been broadcast.
    const deactivated = broadcastLog.find(
      (e) => e.channel === ipcEvent.PLUGIN_DEACTIVATED
    );
    expect(deactivated).toBeDefined();

    await runtime.shutdown();
  });
});

// -- Bug 1: deactivate() deletes active + lifecycle serialization ----------

describe("MainPluginRuntime — deactivate deletes active entry", () => {
  // Helper: inject a fake LoadedPlugin into runtime.active so we can test
  // deactivation of a "successfully loaded" plugin without needing a real
  // plugin file on disk.
  function injectFakeActive(
    runtime: MainPluginRuntime,
    pluginId: string
  ): void {
    runtime.active[pluginId] = {
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      pluginPath: "/fake/path",
      source: "dev",
      bridge: {
        pluginId,
        dispose: () => {},
        log: {} as never,
        commands: {} as never,
        events: {} as never,
        data: {} as never,
      },
      entryShape: "main-entry",
      eagerActivation: false,
      deactivate: () => {},
    } as never;
  }

  it("deactivate() removes the active entry so reactivation is possible", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/reactivate";
    runtime.addValidPlugin({
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/path",
    });

    injectFakeActive(runtime, pluginId);
    expect(runtime.active[pluginId]).toBeDefined();

    await runtime.deactivate(pluginId);

    // The critical assertion: active entry is gone after deactivation.
    expect(runtime.active[pluginId]).toBeUndefined();

    await runtime.shutdown();
  });

  it("deactivate() then activate() actually reactivates (PLUGIN_ACTIVATED fires again)", async () => {
    const broadcastLog: { channel: string; payload: unknown }[] = [];
    const liveSend = vi.fn((channel: string, payload: unknown) => {
      broadcastLog.push({ channel, payload });
    });
    const deps = makeDeps();
    const runtime = new MainPluginRuntime({
      ...deps,
      ipcMain: deps.ipcMain as unknown as Electron.IpcMain,
      getWebContents: () =>
        [
          { send: liveSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
      getCurrentRepository: () => null,
    });

    const pluginId = "@test/reactivate-broadcast";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    // Inject a fake Phase A record + active entry to simulate successful
    // first activation.
    injectFakeRegistered(runtime, entry);
    await runtime.activate(pluginId);

    injectFakeActive(runtime, pluginId);
    broadcastLog.length = 0;

    // Deactivate — clears the registered record (simulating cache bust).
    await runtime.deactivate(pluginId);
    expect(runtime.active[pluginId]).toBeUndefined();

    // Inject a fresh Phase A record for re-activation.
    injectFakeRegistered(runtime, entry);

    // Re-activate — should attempt activation again (will fail at Phase B,
    // but PLUGIN_ACCESS_ANNOUNCE should fire, proving activate() ran).
    await runtime.activate(pluginId);

    const announceCount = broadcastLog.filter(
      (e) => e.channel === ipcEvent.PLUGIN_ACCESS_ANNOUNCE
    ).length;
    // At least one announce from the re-activation attempt.
    expect(announceCount).toBeGreaterThanOrEqual(1);

    await runtime.shutdown();
  });

  it("deactivate() then wakePlugin() re-wakes after real reactivation", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/wake-after-deactivate";
    runtime.addValidPlugin({
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/path",
    });

    // Inject a fake active entry.
    injectFakeActive(runtime, pluginId);

    // Deactivate.
    await runtime.deactivate(pluginId);
    expect(runtime.active[pluginId]).toBeUndefined();

    // wakePlugin will call activate, which will fail (no real file).
    // It should return false because the plugin is not live after the
    // failed activation attempt — NOT true against disposed state.
    const result = await runtime.wakePlugin(pluginId);
    expect(result).toBe(false);
    expect(runtime.active[pluginId]).toBeUndefined();

    await runtime.shutdown();
  });

  it("concurrent deactivate() calls coalesce onto a single teardown", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/concurrent-deactivate";
    runtime.addValidPlugin({
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/path",
    });

    injectFakeActive(runtime, pluginId);

    // Fire two deactivations concurrently.
    const p1 = runtime.deactivate(pluginId);
    const p2 = runtime.deactivate(pluginId);

    await Promise.all([p1, p2]);

    expect(runtime.active[pluginId]).toBeUndefined();

    await runtime.shutdown();
  });
});

// -- Bug 2: epoch-tagged announce/ack ------------------------------------

describe("MainPluginRuntime — activation epoch", () => {
  it("epoch increments across activate cycles", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/epoch-inc";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);

    // First activation (fails at Phase B — fake module throws).
    await runtime.activate(pluginId);
    expect(runtime.getActivationEpoch(pluginId)).toBe(1);

    // Inject again for the second attempt.
    injectFakeRegistered(runtime, entry);

    // Second activation attempt — epoch should increment.
    await runtime.activate(pluginId);
    expect(runtime.getActivationEpoch(pluginId)).toBe(2);

    await runtime.shutdown();
  });

  it("stale-epoch ack is ignored (readiness NOT resolved)", async () => {
    const deps = makeDeps();
    deps.mainWindow = {
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        id: 1,
      },
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    const runtime = new MainPluginRuntime(deps);

    const pluginId = "@test/stale-ack";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    const markSpy = vi.fn();
    runtime.mainStoreClient!.markPluginReady = markSpy;

    // Inject fake Phase A records for each activation attempt.
    injectFakeRegistered(runtime, entry);

    // Trigger activation to set epoch=1.
    await runtime.activate(pluginId);

    // Inject again for second attempt.
    injectFakeRegistered(runtime, entry);

    // Trigger again to set epoch=2 (simulates fail → retry).
    await runtime.activate(pluginId);
    expect(runtime.getActivationEpoch(pluginId)).toBe(2);

    const ackHandlers =
      deps.ipcMain.listeners[ipcEvent.PLUGIN_ACTIVATED_ACK] ?? [];

    // Send ack with stale epoch=1.
    ackHandlers[0]({}, { pluginId, epoch: 1 });
    expect(markSpy).not.toHaveBeenCalled();

    // Send ack with current epoch=2.
    ackHandlers[0]({}, { pluginId, epoch: 2 });
    expect(markSpy).toHaveBeenCalledWith(pluginId);

    await runtime.shutdown();
  });

  it("ack without epoch (undefined) is treated as stale", async () => {
    const deps = makeDeps();
    deps.mainWindow = {
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        id: 1,
      },
      isDestroyed: () => false,
    } as unknown as Electron.BrowserWindow;
    const runtime = new MainPluginRuntime(deps);

    const pluginId = "@test/no-epoch-ack";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    const markSpy = vi.fn();
    runtime.mainStoreClient!.markPluginReady = markSpy;

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);

    // Trigger activation to set epoch.
    await runtime.activate(pluginId);

    const ackHandlers =
      deps.ipcMain.listeners[ipcEvent.PLUGIN_ACTIVATED_ACK] ?? [];

    // Send ack without epoch field.
    ackHandlers[0]({}, { pluginId });
    expect(markSpy).not.toHaveBeenCalled();

    await runtime.shutdown();
  });

  it("PLUGIN_ACCESS_ANNOUNCE includes epoch in payload", async () => {
    const broadcastLog: { channel: string; payload: unknown }[] = [];
    const liveSend = vi.fn((channel: string, payload: unknown) => {
      broadcastLog.push({ channel, payload });
    });
    const deps = makeDeps();
    const runtime = new MainPluginRuntime({
      ...deps,
      ipcMain: deps.ipcMain as unknown as Electron.IpcMain,
      getWebContents: () =>
        [
          { send: liveSend, isDestroyed: () => false },
        ] as unknown as Electron.WebContents[],
      getCurrentRepository: () => null,
    });

    const pluginId = "@test/epoch-announce";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    };
    runtime.addValidPlugin(entry);

    await runtime.start();

    // Inject a fake Phase A record so activate() proceeds to Phase B.
    injectFakeRegistered(runtime, entry);
    await runtime.activate(pluginId);

    const announce = broadcastLog.find(
      (e) => e.channel === ipcEvent.PLUGIN_ACCESS_ANNOUNCE
    );
    expect(announce).toBeDefined();
    expect((announce!.payload as { epoch: number }).epoch).toBe(1);

    await runtime.shutdown();
  });

  it("PLUGIN_GET_INITIAL_STATE includes epoch in announcedPlugins and activePlugins", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/epoch-snapshot";
    runtime.addValidPlugin({
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
      path: "/fake/path",
    });

    // Simulate an active plugin with epoch.
    const { makeLoggingGate } = await import("../makeLoggingGate");
    runtime.active[pluginId] = {
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:some.label"],

        trust: "verified",
      },
      source: "dev",
    } as never;
    // Set epoch via activate (which will fail but sets the epoch).
    // Instead, directly poke the epoch for a controlled test.
    (
      runtime as unknown as { activationEpoch: Record<string, number> }
    ).activationEpoch[pluginId] = 3;

    const handler = deps.ipcMain.handlers[ipcEvent.PLUGIN_GET_INITIAL_STATE];
    const result = handler({}) as {
      activePlugins: {
        pluginId: string;
        version: string;
        source: string;
        epoch: number;
      }[];
      announcedPlugins: { pluginId: string; epoch: number }[];
    };

    const activeEntry = result.activePlugins.find(
      (p) => p.pluginId === pluginId
    );
    expect(activeEntry).toBeDefined();
    expect(activeEntry!.epoch).toBe(3);
    expect(activeEntry!.version).toBe("0.1.0");
    expect(activeEntry!.source).toBe("dev");

    // Add an announced-only plugin.
    const announcedId = "@test/epoch-announced";
    runtime.addValidPlugin({
      id: announcedId,
      manifest: {
        id: announcedId,
        main: "dist/main.js",
        version: "0.1.0",
        access: ["data:other"],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/announced",
    });
    (runtime as unknown as { gates: Record<string, unknown> }).gates[
      announcedId
    ] = makeLoggingGate(announcedId, ["data:other"]);
    // Phase must be "activating" — gate presence alone no longer implies
    // announced status (gates are minted at load for all installed plugins).
    (runtime as unknown as { phases: Record<string, string> }).phases[
      announcedId
    ] = "activating";
    (
      runtime as unknown as { activationEpoch: Record<string, number> }
    ).activationEpoch[announcedId] = 5;

    const result2 = handler({}) as {
      announcedPlugins: { pluginId: string; epoch: number }[];
    };
    const announcedEntry = result2.announcedPlugins.find(
      (p) => p.pluginId === announcedId
    );
    expect(announcedEntry).toBeDefined();
    expect(announcedEntry!.epoch).toBe(5);

    await runtime.shutdown();
  });
});

describe("MainPluginRuntime — fallback Phase A in activate()", () => {
  it("activate() without a registered record runs fallback Phase A and fails with require-failed", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/fallback-phase-a";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/nonexistent-fallback",
    };
    runtime.addValidPlugin(entry);

    // Do NOT inject a fake registered record — activate() should take
    // the fallback Phase A branch (loadAndRegisterPlugin), which will
    // fail with require-failed because the path doesn't exist.
    await runtime.activate(pluginId);

    expect(runtime.active[pluginId]).toBeUndefined();

    const erroredPlugins = (
      runtime as unknown as { erroredPlugins: Record<string, string> }
    ).erroredPlugins;
    expect(erroredPlugins[pluginId]).toBeDefined();
    expect(erroredPlugins[pluginId]).not.toMatch(/\n|reinstall/);

    await runtime.shutdown();
  });
});

describe("MainPluginRuntime — Phase A throwing a hostile error", () => {
  it("records the failure and still returns when the default export read throws an error with a throwing stack", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "phase-a-hostile-"));
    try {
      mkdirSync(path.join(dir, "dist"));
      writeFileSync(
        path.join(dir, "dist", "main.js"),
        `module.exports = { get default() { throw { message: "boom", get stack() { throw new Error("stack"); } }; } };`
      );
      const deps = makeDeps();
      const runtime = new MainPluginRuntime(deps);
      await runtime.start();

      const pluginId = "@test/hostile-throw";
      runtime.addValidPlugin({
        id: pluginId,
        manifest: {
          id: pluginId,
          main: "dist/main.js",
          version: "0.1.0",
          access: [],
          trust: "unsigned",
        },
        source: "dev",
        path: dir,
      } as ValidPlugin);

      await expect(runtime.activate(pluginId)).resolves.not.toThrow();
      const erroredPlugins = (
        runtime as unknown as { erroredPlugins: Record<string, string> }
      ).erroredPlugins;
      expect(erroredPlugins[pluginId]).toBe("boom");

      await runtime.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("MainPluginRuntime — stale registered record after failed activation", () => {
  it("failed activation deletes registered record so retry runs fresh Phase A", async () => {
    const deps = makeDeps();
    const runtime = new MainPluginRuntime(deps);
    await runtime.start();

    const pluginId = "@test/retry-fresh-phase-a";
    const entry: ValidPlugin = {
      id: pluginId,
      manifest: {
        id: pluginId,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],

        trust: "unsigned",
      },
      source: "dev",
      path: "/fake/nonexistent",
    };
    runtime.addValidPlugin(entry);

    // Inject a fake Phase A record whose activate throws.
    injectFakeRegistered(runtime, entry);

    // First activation — fails at Phase B (fake module throws).
    await runtime.activate(pluginId);
    expect(runtime.active[pluginId]).toBeUndefined();

    // The registered record should have been deleted on failure.
    const registered = (
      runtime as unknown as { registered: Record<string, unknown> }
    ).registered;
    expect(registered[pluginId]).toBeUndefined();

    // Retry: activate() should attempt a fresh Phase A (which will fail
    // with require-failed because the path doesn't exist — NOT
    // "bridge has been disposed").
    await runtime.activate(pluginId);
    expect(runtime.active[pluginId]).toBeUndefined();

    // The error should be require-failed (from the fallback Phase A),
    // not activate-failed (which would mean it reused the stale record).
    const erroredPlugins = (
      runtime as unknown as { erroredPlugins: Record<string, string> }
    ).erroredPlugins;
    expect(erroredPlugins[pluginId]).toBeDefined();
    expect(erroredPlugins[pluginId]).not.toMatch(/\n|reinstall/);

    await runtime.shutdown();
  });
});

// Discovery can list one id more than once (bundled + user + dev). The id
// index behind getInstalledManifest must name the same entry every
// validPlugins.find() in the lifecycle code returns — the first — or bridge
// identity and activation would act on different copies of the plugin. The
// path index the protocol handler serves from is last-wins (matching the
// renderer's pluginPaths snapshot) and must survive while any copy remains.
describe("MainPluginRuntime — validPluginIndex with a duplicate id", () => {
  const ID = "@test/dup";

  function entryFrom(source: ValidPlugin["source"]): ValidPlugin {
    return {
      id: ID,
      manifest: {
        id: ID,
        main: "dist/main.js",
        version: source === "bundled" ? "1.0.0" : "2.0.0",
        access: [],
        trust: "verified",
      },
      source,
      path: `/fake/${source}/dup`,
    };
  }

  function firstFound(runtime: MainPluginRuntime) {
    return runtime.validPlugins.find((p) => p.id === ID)?.manifest;
  }

  // Three copies, not two: with two, the first and last survivor after one
  // retire are the same entry, so first-wins and last-wins re-pointing would
  // both pass.
  it("keeps both indexes on a surviving copy through each retire", async () => {
    const runtime = new MainPluginRuntime(makeDeps());
    const bundled = entryFrom("bundled");
    const user = entryFrom("user");
    const dev = entryFrom("dev");

    runtime.addValidPlugin(bundled);
    runtime.addValidPlugin(user);
    runtime.addValidPlugin(dev);
    // Registers the runtime singleton getPluginResolvedPath reads; discovery
    // is stubbed empty, so the seeded entries are all it holds.
    await runtime.start();

    // Later adds must not overwrite the id index; the path index is last-wins.
    expect(runtime.getInstalledManifest(ID)).toBe(bundled.manifest);
    expect(runtime.getInstalledManifest(ID)).toBe(firstFound(runtime));
    expect(getPluginResolvedPath(ID)).toBe(dev.path);

    // retire() removes the first copy. The id index follows .find() to the
    // next survivor; the path stays on the last one rather than vanishing.
    await runtime.retire(ID);
    expect(runtime.validPlugins).toEqual([user, dev]);
    expect(runtime.getInstalledManifest(ID)).toBe(user.manifest);
    expect(runtime.getInstalledManifest(ID)).toBe(firstFound(runtime));
    expect(getPluginResolvedPath(ID)).toBe(dev.path);

    await runtime.retire(ID);
    expect(runtime.validPlugins).toEqual([dev]);
    expect(runtime.getInstalledManifest(ID)).toBe(dev.manifest);
    expect(getPluginResolvedPath(ID)).toBe(dev.path);

    await runtime.retire(ID);
    expect(runtime.validPlugins).toEqual([]);
    expect(runtime.getInstalledManifest(ID)).toBeUndefined();
    expect(getPluginResolvedPath(ID)).toBeNull();

    await runtime.shutdown();
  });
});
