// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Post-boot renderer-entry hot reload: main pushes PLUGIN_RENDERER_ENTRY and
// the renderer imports, drops, or re-imports one plugin's entry bundle without
// a restart.

import { definePluginRenderer } from "@lore-vcs/desktop-plugins-sdk/renderer";
import { configureStore } from "@reduxjs/toolkit";
import { ipcEvent } from "@shared/ipcEvents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  contributionRegistry,
  __resetContributionRegistryForTests,
} from "../contributionRegistry";
import {
  getPluginBridge,
  __resetPluginBridgeRegistryForTests,
} from "../pluginBridgeRegistry";
import {
  getPluginDataStore,
  __resetPluginDataStoreRegistryForTests,
} from "../pluginDataStoreRegistry";
import { removePluginPath, setPluginPath } from "../pluginPathRegistry";
import {
  getPluginPortSnapshot,
  setPluginPortLive,
  __resetPluginPortRegistryForTests,
} from "../pluginPortRegistry";
import {
  getEntry,
  isActivated,
  __resetRendererEntryRegistryForTests,
} from "../rendererEntryRegistry";
import { RendererPluginRuntime } from "../RendererPluginRuntime";
import { importRendererEntry, setRendererImport } from "./rendererImportSeam";

import type { RendererIpcBridge } from "../RendererPluginRuntime";
import type { PluginPort } from "@lore-vcs/desktop-plugins-sdk";
import type {
  PluginRendererEntry,
  RendererRegistrar,
} from "@lore-vcs/desktop-plugins-sdk/renderer";

// setPluginPath / removePluginPath are vi.fn() so the load and unload paths
// can be asserted on; getPluginPath always answers so the loader's dev-mode
// ordering pre-flight stays quiet.
vi.mock("../pluginPathRegistry", () => ({
  getPluginPath: (id: string) => `/mock/path/${id}`,
  setPluginPaths: vi.fn(),
  setPluginPath: vi.fn(),
  removePluginPath: vi.fn(),
}));

const PLUGIN = "@test/reload";
const OTHER = "@test/alpha";
const RENDERER = "dist/renderer.js";
const PLUGIN_PATH = "/abs/p";
const SLOT = "toolbar.right";

// Two foreign plugin keys, and the grant that reaches each. Used to observe
// which access list the runtime handed the plugin's gate — and, where a
// reload changes the list, to tell the two lists apart: each grant reaches
// exactly one key, so one read permitted and the other denied pins down
// which manifest's grants the gate was built from.
const FOREIGN = "@test/other";
const FOREIGN_KEY = "branches";
const GRANT = `data:plugin:${FOREIGN}/${FOREIGN_KEY}`;
const FOREIGN_KEY_B = "commits";
const GRANT_B = `data:plugin:${FOREIGN}/${FOREIGN_KEY_B}`;

// The URL the loader must import, spelled out rather than pattern-matched:
// DEV is forced on and getPluginPath is mocked below, so this is exact.
function entryUrl(generation?: number): string {
  const bust = generation === undefined ? "" : `?v=${generation}`;
  return `/@fs//mock/path/${PLUGIN}/${RENDERER}${bust}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let ipc: RendererIpcBridge;

function makeIpc(): RendererIpcBridge {
  return {
    invoke: vi.fn().mockResolvedValue({
      activePlugins: [],
      pluginPaths: {},
      installedPlugins: [],
    }),
    send: vi.fn(),
    // rendererBridge stores ipc.on()'s return value as its unsubscribe fn.
    on: vi.fn().mockReturnValue(() => {}),
    off: vi.fn(),
  };
}

async function boot(): Promise<{
  runtime: RendererPluginRuntime;
  store: ReturnType<typeof configureStore>;
}> {
  const runtime = new RendererPluginRuntime({
    ipcRenderer: ipc,
    importRendererEntry,
  });
  const store = configureStore({
    reducer: (state = {}) => state,
    middleware: (gdm) => gdm().concat(runtime.middlewares),
  });
  runtime.bindStore(store);
  await runtime.start();
  return { runtime, store };
}

function makeEntry(
  hooks: Partial<PluginRendererEntry<never>> = {}
): ReturnType<typeof definePluginRenderer> {
  return definePluginRenderer(() => ({
    register: hooks.register ?? (() => undefined),
    activate: hooks.activate,
    deactivate: hooks.deactivate,
  }));
}

function provideSlot(reg: RendererRegistrar<never>): undefined {
  reg.provide(SLOT, () => null, { mode: "append" });
  return undefined;
}

function ids(entries: readonly { pluginId: string }[]): string[] {
  return entries.map((e) => e.pluginId);
}

// Drives the per-id chain the runtime installed on PLUGIN_RENDERER_ENTRY.
function pushEntryMessage(payload: unknown): void {
  const calls = vi.mocked(ipc.on).mock.calls;
  const call = calls.find(
    ([channel]) => channel === ipcEvent.PLUGIN_RENDERER_ENTRY
  );
  if (!call) {
    throw new Error("PLUGIN_RENDERER_ENTRY listener was never installed");
  }
  call[1](payload);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// Two turns: one for the chain's own then/catch/finally, one for the
// fire-and-forget activate() hook and the registry's coalesced notify.
async function settle(): Promise<void> {
  await flush();
  await flush();
}

const activatedPayload = (pluginId: string, epoch: number) => ({
  pluginId,
  access: [],
  version: "0.1.0",
  source: "dev" as const,
  trust: "unsigned" as const,
  epoch,
});

// Lets a test hold a plugin's deactivate() open and assert what the runtime
// does while that teardown is still in flight.
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = () => r();
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// Setup / Teardown
// ---------------------------------------------------------------------------

let originalDev: boolean;

beforeEach(() => {
  originalDev = import.meta.env.DEV;
  (import.meta.env as unknown as { DEV: boolean }).DEV = true;
  ipc = makeIpc();
  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window.electron = { ipcRenderer: ipc };
  vi.mocked(setPluginPath).mockClear();
  vi.mocked(removePluginPath).mockClear();
});

afterEach(() => {
  (import.meta.env as unknown as { DEV: boolean }).DEV = originalDev;
  setRendererImport(null);
  __resetRendererEntryRegistryForTests();
  __resetPluginBridgeRegistryForTests();
  __resetPluginDataStoreRegistryForTests();
  __resetPluginPortRegistryForTests();
  __resetContributionRegistryForTests();
  vi.restoreAllMocks();
});

// Every bridge.dispose() invokes PLUGIN_BRIDGE_DISPOSE on the same ipc mock
// window.electron.ipcRenderer points at, so counting them is how these tests
// tell "the old bridge was torn down" from "the new one was killed too".
function bridgeDisposeCount(): number {
  return vi
    .mocked(ipc.invoke)
    .mock.calls.filter(
      ([channel]) => channel === ipcEvent.PLUGIN_BRIDGE_DISPOSE
    ).length;
}

// Generations the loader acked, in order. One ack per successful register().
function ackedGenerations(): unknown[] {
  return vi
    .mocked(ipc.send)
    .mock.calls.filter(
      ([channel]) => channel === ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED
    )
    .map(([, payload]) => (payload as { generation: unknown }).generation);
}

function dataGetCount(): number {
  return vi
    .mocked(ipc.send)
    .mock.calls.filter(
      ([channel, payload]) =>
        channel === ipcEvent.PLUGIN_MESSAGE_TO_MAIN &&
        (payload as { message?: { kind?: string } } | undefined)?.message
          ?.kind === "data-get"
    ).length;
}

// The access list the runtime handed a plugin's gate is private, so these
// tests read it through the one thing it changes from outside: a granted
// foreign read leaves the renderer as a data-get channel message, a denied
// one resolves NOT_EXPOSED without ever reaching the wire.
function foreignReadReachesMain(key: string = FOREIGN_KEY): boolean {
  const store = getPluginDataStore(PLUGIN);
  if (!store) {
    throw new Error(`no per-plugin data store registered for ${PLUGIN}`);
  }
  const before = dataGetCount();
  void store.getAsync(FOREIGN, key);
  return dataGetCount() > before;
}

// Stands in for the wrapped MessagePort the preload hands over; the runtime
// only ever disposes it, which is what these tests watch for.
function fakePort(): PluginPort {
  return {
    postMessage: vi.fn(),
    onMessage: vi.fn(() => ({ dispose: vi.fn() })),
    dispose: vi.fn(),
  };
}

// ---------------------------------------------------------------------------
// 1. load after boot
// ---------------------------------------------------------------------------

describe("renderer entry load after boot", () => {
  it("seeds the path, imports the generation-stamped URL, registers and acks", async () => {
    const register = vi.fn(() => undefined as undefined);
    const importFn = vi
      .fn()
      .mockResolvedValue({ default: makeEntry({ register }) });
    setRendererImport(importFn);

    const { runtime } = await boot();
    // Boot had no installed plugins, so nothing was imported yet — this
    // proves the import below came from the push, not from start().
    expect(importFn).not.toHaveBeenCalled();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    expect(importFn).toHaveBeenCalledTimes(1);
    expect(importFn.mock.calls[0][0]).toMatch(/dist\/renderer\.js\?v=1$/);
    expect(setPluginPath).toHaveBeenCalledWith(PLUGIN, PLUGIN_PATH);
    expect(register).toHaveBeenCalledTimes(1);
    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
      { pluginId: PLUGIN, generation: 1 }
    );
    expect(getEntry(PLUGIN)).not.toBeNull();

    await runtime.shutdown();
  });

  it("warns and does nothing when the push carries no renderer path", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const importFn = vi.fn().mockResolvedValue({ default: makeEntry({}) });
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({ pluginId: PLUGIN, action: "load", generation: 1 });
    await settle();

    expect(importFn).not.toHaveBeenCalled();
    expect(getEntry(PLUGIN)).toBeNull();
    expect(
      warnSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("no renderer path")
      ).length
    ).toBeGreaterThan(0);

    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 2. PLUGIN_ACTIVATED before the load is replayed once register() succeeds
// ---------------------------------------------------------------------------

describe("activation arriving before the load", () => {
  it("replays the pending activation after the pushed entry registers, and acks first", async () => {
    // The ack is what re-arms rendererLive on main and clears "Restart to
    // apply", so it must not sit behind a plugin's activate().
    const order: string[] = [];
    const activate = vi.fn(() => {
      order.push("activate");
    });
    const importFn = vi
      .fn()
      .mockResolvedValue({ default: makeEntry({ activate }) });
    setRendererImport(importFn);

    const { runtime, store } = await boot();
    vi.mocked(ipc.send).mockImplementation((channel: string) => {
      if (channel === ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED) {
        order.push("ack");
      }
    });

    // Main activates a plugin's backend before it tells the renderer to load
    // the bundle, so the activation lands with no entry to run it against.
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();
    expect(activate).not.toHaveBeenCalled();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    expect(activate).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["ack", "activate"]);

    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 3. unload
// ---------------------------------------------------------------------------

describe("renderer entry unload", () => {
  it("disposes contributions and drops the entry and the plugin path", async () => {
    const importFn = vi
      .fn()
      .mockResolvedValue({ default: makeEntry({ register: provideSlot }) });
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    expect(ids(contributionRegistry.get(SLOT))).toEqual([PLUGIN]);

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    expect(contributionRegistry.get(SLOT)).toHaveLength(0);
    expect(getEntry(PLUGIN)).toBeNull();
    expect(removePluginPath).toHaveBeenCalledWith(PLUGIN);
    // An unload must not re-import anything.
    expect(importFn).toHaveBeenCalledTimes(1);

    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 4. reload
// ---------------------------------------------------------------------------

describe("renderer entry reload", () => {
  it("tears the old entry down before importing a fresh URL and acks the new generation", async () => {
    const order: string[] = [];
    const registerV2 = vi.fn(() => undefined as undefined);
    const entryV1 = makeEntry({
      register: provideSlot,
      activate: () => {
        order.push("activate-v1");
      },
      deactivate: () => {
        order.push("deactivate-v1");
      },
    });
    const entryV2 = makeEntry({ register: registerV2 });

    const modules = [{ default: entryV1 }, { default: entryV2 }];
    const importFn = vi.fn((url: string) => {
      order.push(`import:${url}`);
      return Promise.resolve(modules.shift());
    });
    setRendererImport(importFn);

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();
    expect(order).toContain("activate-v1");

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    const urls = importFn.mock.calls.map((c) => c[0]);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toMatch(/dist\/renderer\.js\?v=1$/);
    expect(urls[1]).toMatch(/dist\/renderer\.js\?v=2$/);
    expect(registerV2).toHaveBeenCalledTimes(1);
    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
      { pluginId: PLUGIN, generation: 2 }
    );
    // The old bundle's deactivate() must finish before the new one is
    // imported — that is what the per-id chain buys.
    expect(order.indexOf("deactivate-v1")).toBeGreaterThan(-1);
    expect(order.indexOf("deactivate-v1")).toBeLessThan(
      order.indexOf(`import:${urls[1]}`)
    );

    await runtime.shutdown();
  });

  // Main's real reload sequence (plan 3.6): PLUGIN_DEACTIVATED → unload →
  // the replacement instance's Phase A/B (PLUGIN_ACTIVATED at a new epoch,
  // which registers a new bridge and a pending activation because the unload
  // removed the entry) → reload. The reload's leading unload must not touch
  // any of the new instance's state.
  it("keeps the replacement instance's bridge and store when main re-activated before the reload", async () => {
    const activateV1 = vi.fn();
    const activateV2 = vi.fn();
    const entryV1 = makeEntry({
      register: provideSlot,
      activate: activateV1,
      deactivate: vi.fn(),
    });
    const entryV2 = makeEntry({ register: provideSlot, activate: activateV2 });

    const modules = [{ default: entryV1 }, { default: entryV2 }];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();
    expect(activateV1).toHaveBeenCalledTimes(1);

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();
    expect(bridgeDisposeCount()).toBe(1);
    expect(getPluginBridge(PLUGIN)).toBeNull();

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    // The replacement instance comes up on main before the reload push.
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 2),
    });
    await settle();
    const newBridge = getPluginBridge(PLUGIN);
    expect(newBridge).not.toBeNull();
    expect(activateV2).not.toHaveBeenCalled();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // The reload's leading unload saw no live entry, so it must have left the
    // new instance's bridge, phase and store alone.
    expect(bridgeDisposeCount()).toBe(1);
    expect(getPluginBridge(PLUGIN)).toBe(newBridge);
    expect(getPluginDataStore(PLUGIN)).not.toBeNull();

    // The pending activation recorded at epoch 2 replays against that live
    // bridge, so the new bundle actually activates.
    expect(activateV2).toHaveBeenCalledTimes(1);
    expect(isActivated(PLUGIN)).toBe(true);
    expect(ids(contributionRegistry.get(SLOT))).toEqual([PLUGIN]);
    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
      { pluginId: PLUGIN, generation: 2 }
    );

    await runtime.shutdown();
  });

  it("drops the dormant bookkeeping when unloading an entry main never activated", async () => {
    const importFn = vi
      .fn()
      .mockResolvedValue({ default: makeEntry({ register: provideSlot }) });
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    expect(isActivated(PLUGIN)).toBe(false);
    expect(getPluginDataStore(PLUGIN)).not.toBeNull();

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    expect(contributionRegistry.get(SLOT)).toHaveLength(0);
    expect(getEntry(PLUGIN)).toBeNull();
    // Nothing of main's is mid-flight for this id, so the gate, phase and
    // data store go too — the store registration is the observable half.
    expect(getPluginDataStore(PLUGIN)).toBeNull();
    // No bridge ever existed, so nothing was disposed.
    expect(bridgeDisposeCount()).toBe(0);

    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 5. a failed load reports the error and never acks
// ---------------------------------------------------------------------------

describe("failed renderer entry load", () => {
  it("sends PLUGIN_RENDERER_ERROR and no registration ack", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn().mockRejectedValue(new Error("import blew up")));

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 7,
    });
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "import" })
    );
    expect(ipc.send).not.toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
      expect.anything()
    );
    expect(getEntry(PLUGIN)).toBeNull();

    warnSpy.mockRestore();
    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 6. per-id serialisation, cross-id independence
// ---------------------------------------------------------------------------

describe("renderer entry message serialisation", () => {
  it("runs an unload only after the load it queued behind has finished", async () => {
    const register = vi.fn(() => undefined as undefined);
    let resolveImport: (mod: unknown) => void = () => {};
    const importFn = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve;
        })
    );
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    // The load is still mid-import, so the unload has not started.
    expect(register).not.toHaveBeenCalled();
    expect(removePluginPath).not.toHaveBeenCalled();

    resolveImport({ default: makeEntry({ register }) });
    await settle();

    expect(register).toHaveBeenCalledTimes(1);
    expect(removePluginPath).toHaveBeenCalledWith(PLUGIN);
    expect(getEntry(PLUGIN)).toBeNull();

    await runtime.shutdown();
  });

  it("does not let one plugin's pending import block another plugin", async () => {
    const registerOther = vi.fn(() => undefined as undefined);
    let resolvePlugin: (mod: unknown) => void = () => {};
    const importFn = vi.fn((url: string) => {
      if (url.includes("alpha")) {
        return Promise.resolve({
          default: makeEntry({ register: registerOther }),
        });
      }
      return new Promise((resolve) => {
        resolvePlugin = resolve;
      });
    });
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    pushEntryMessage({
      pluginId: OTHER,
      action: "load",
      renderer: RENDERER,
      pluginPath: "/abs/other",
      generation: 1,
    });
    await settle();

    expect(registerOther).toHaveBeenCalledTimes(1);
    expect(getEntry(OTHER)).not.toBeNull();
    expect(getEntry(PLUGIN)).toBeNull();

    resolvePlugin({ default: makeEntry({}) });
    await settle();
    expect(getEntry(PLUGIN)).not.toBeNull();

    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 7. a contributionRegistry subscriber stops and starts rendering
// ---------------------------------------------------------------------------

describe("contributionRegistry subscribers across a reload", () => {
  it("is notified with an empty list on unload and with the NEW component on reload", async () => {
    // Distinct component identities per version: asserting on pluginId alone
    // cannot tell "the new bundle's contribution" from "the old one that was
    // never dropped", which is the whole point of a hot reload.
    const ComponentV1: () => null = () => null;
    const ComponentV2: () => null = () => null;
    const provideComponent =
      (component: () => null) =>
      (reg: RendererRegistrar<never>): undefined => {
        reg.provide(SLOT, component, { mode: "append" });
        return undefined;
      };

    const modules = [
      { default: makeEntry({ register: provideComponent(ComponentV1) }) },
      { default: makeEntry({ register: provideComponent(ComponentV2) }) },
    ];
    const importFn = vi.fn((_url: string) => Promise.resolve(modules.shift()));
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    expect(contributionRegistry.get(SLOT).map((e) => e.component)).toEqual([
      ComponentV1,
    ]);

    // What a mounted OverridableSlot does: re-read the tag on every notify.
    const seen: unknown[][] = [];
    const sub = contributionRegistry.subscribe(SLOT, () => {
      seen.push(contributionRegistry.get(SLOT).map((e) => e.component));
    });

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();
    expect(seen[seen.length - 1]).toEqual([]);

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // Initial v1 (asserted above) → [] → v2, so a subscriber that re-reads
    // on every notify never renders a stale body.
    expect(seen).toEqual([[], [ComponentV2]]);
    expect(ids(contributionRegistry.get(SLOT))).toEqual([PLUGIN]);
    // The replacement came from a fresh, generation-stamped import — the
    // module cache would otherwise hand back ComponentV1.
    expect(importFn.mock.calls.map((c) => c[0])).toEqual([
      entryUrl(1),
      entryUrl(2),
    ]);

    sub.dispose();
    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 8. malformed and unknown pushes are dropped
// ---------------------------------------------------------------------------

describe("malformed renderer entry pushes", () => {
  it("warns and does not throw when the payload has no pluginId", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn());

    const { runtime } = await boot();

    expect(() =>
      pushEntryMessage({ action: "load", renderer: RENDERER, generation: 1 })
    ).not.toThrow();
    expect(() => pushEntryMessage(null)).not.toThrow();
    await settle();

    expect(
      warnSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("without a pluginId")
      ).length
    ).toBe(2);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("warns and does nothing for an unknown action", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const importFn = vi.fn();
    setRendererImport(importFn);

    const { runtime } = await boot();

    pushEntryMessage({ pluginId: PLUGIN, action: "detonate", generation: 1 });
    await settle();

    expect(importFn).not.toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("unknown action")
      ).length
    ).toBe(1);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 9. a reload racing a deactivate() that has not returned yet
//
// PLUGIN_DEACTIVATED starts the old instance's deactivate() from the Redux
// middleware, which cannot await. An unload/reload arriving behind it sees an
// already-demoted entry, so without the in-flight teardown handle it would
// import the replacement bundle while the old hook is still running.
// ---------------------------------------------------------------------------

describe("renderer entry reload racing an in-flight deactivate()", () => {
  it("holds the queued unload and reload until the blocked deactivate() settles", async () => {
    const blocked = deferred();
    const registerV2 = vi.fn(() => undefined as undefined);
    const entryV1 = makeEntry({
      register: provideSlot,
      activate: vi.fn(),
      deactivate: () => blocked.promise,
    });
    const entryV2 = makeEntry({ register: registerV2 });

    const modules = [{ default: entryV1 }, { default: entryV2 }];
    const importFn = vi.fn((_url: string) => Promise.resolve(modules.shift()));
    setRendererImport(importFn);

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);

    // Main's reload sequence, with the old deactivate() refusing to return.
    // The flush between the unload and the replacement's activation is the
    // realistic shape — each arrives on its own IPC turn — and it is what
    // lets the unload reach the teardown it has to wait for.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    // The replacement instance comes up on main before the reload push.
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 2),
    });
    const newBridge = getPluginBridge(PLUGIN);
    expect(newBridge).not.toBeNull();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // Still inside the old deactivate(): the replacement bundle must not
    // have been imported, so its register() cannot have run against the
    // half-torn-down instance either.
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(registerV2).not.toHaveBeenCalled();
    expect(ackedGenerations()).toEqual([1]);

    blocked.resolve();
    await vi.waitFor(() => expect(registerV2).toHaveBeenCalledTimes(1));

    expect(importFn.mock.calls.map((c) => c[0])).toEqual([
      entryUrl(1),
      entryUrl(2),
    ]);
    expect(ackedGenerations()).toEqual([1, 2]);
    // The queued unload resumed after main had already registered the
    // replacement's bridge; it must leave that bridge alone.
    expect(getPluginBridge(PLUGIN)).toBe(newBridge);
    // Zero, not one: the settling teardown belonged to epoch 1, so its epoch
    // guard skipped disposing even the bridge it had unregistered.
    expect(bridgeDisposeCount()).toBe(0);

    await runtime.shutdown();
  });

  it("parks the replacement's activation instead of re-running the dead bundle's activate()", async () => {
    const blocked = deferred();
    const activateV1 = vi.fn();
    const deactivateV1 = vi.fn(() => blocked.promise);
    const activateV2 = vi.fn();
    const entryV1 = makeEntry({
      register: provideSlot,
      activate: activateV1,
      deactivate: deactivateV1,
    });
    const entryV2 = makeEntry({ register: provideSlot, activate: activateV2 });

    const modules = [{ default: entryV1 }, { default: entryV2 }];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();
    expect(activateV1).toHaveBeenCalledTimes(1);

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();
    expect(deactivateV1).toHaveBeenCalledTimes(1);

    // Epoch 2 lands while epoch 1's deactivate() is still running. The dead
    // entry has already left the registry, so this must park as a pending
    // activation for the bundle that has not been imported yet — running the
    // old bundle's activate() here would hand v1 the new instance's bridge
    // and leave v2 permanently inactive.
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 2),
    });
    const newBridge = getPluginBridge(PLUGIN);
    expect(newBridge).not.toBeNull();
    expect(activateV1).toHaveBeenCalledTimes(1);

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();
    expect(activateV2).not.toHaveBeenCalled();

    blocked.resolve();
    await vi.waitFor(() => expect(activateV2).toHaveBeenCalledTimes(1));

    // The old bundle's activate() ran once, for its own epoch, and never
    // again; the replacement's ran against the bridge main registered.
    expect(activateV1).toHaveBeenCalledTimes(1);
    expect(deactivateV1).toHaveBeenCalledTimes(1);
    expect(getPluginBridge(PLUGIN)).toBe(newBridge);
    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
      { pluginId: PLUGIN, generation: 2 }
    );

    await runtime.shutdown();
  });

  it("leaves the replacement epoch's transport port attached when the stale deactivate() settles", async () => {
    const blocked = deferred();
    const entryV1 = makeEntry({
      register: provideSlot,
      deactivate: () => blocked.promise,
    });
    setRendererImport(vi.fn(() => Promise.resolve({ default: entryV1 })));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();

    // Epoch 2 comes up and completes its port handoff while epoch 1's
    // deactivate() is still running.
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 2),
    });
    const port = fakePort();
    setPluginPortLive(PLUGIN, port);
    expect(getPluginPortSnapshot(PLUGIN)).toEqual({ state: "live", port });

    blocked.resolve();
    await settle();

    // The settling teardown belongs to epoch 1, so clearing the slot here
    // would dispose the transport epoch 2 is already using.
    expect(getPluginPortSnapshot(PLUGIN)).toEqual({ state: "live", port });
    expect(port.dispose).not.toHaveBeenCalled();

    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 10. post-boot loads that import cleanly but fail afterwards
// ---------------------------------------------------------------------------

describe("post-boot renderer entry failing after a successful import", () => {
  it("reports stage brand-check, never acks, and stores no entry", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn().mockResolvedValue({ default: {} }));

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "brand-check" })
    );
    expect(ackedGenerations()).toEqual([]);
    expect(getEntry(PLUGIN)).toBeNull();

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("reports stage register, never acks, and stores no entry when register() throws", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entry = makeEntry({
      register: () => {
        throw new Error("register blew up");
      },
    });
    setRendererImport(vi.fn().mockResolvedValue({ default: entry }));

    const { runtime } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "register" })
    );
    expect(ackedGenerations()).toEqual([]);
    // A plugin whose register() threw must never become activatable.
    expect(getEntry(PLUGIN)).toBeNull();

    warnSpy.mockRestore();
    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 11. the access list a post-boot load gives the plugin
//
// A renderer-entry push carries no access list, so the load reuses whatever
// main last announced for that id, falling back to the boot descriptor for an
// id main has not announced in this process. These tests read the resulting
// gate through foreignReadReachesMain() — see the helper for why that is the
// observable.
// ---------------------------------------------------------------------------

describe("access grants on a post-boot renderer entry load", () => {
  it("reuses the grants main last announced when the push carries none", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn(() => Promise.resolve({ default: makeEntry({}) })));

    const { runtime, store } = await boot();

    // Phase A: main announces the grants, then pushes the entry. Nothing is
    // loaded yet and the snapshot had no descriptor for this id, so the
    // announced list is all the load has to go on.
    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    // Deactivation rebuilds the gate from the descriptor the load recorded,
    // which is the only consumer of that fallback — a load that defaulted to
    // [] instead would hand the dormant plugin an empty gate here.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();

    expect(foreignReadReachesMain()).toBe(true);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("forgets the announced grants once an unload drops the id", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn(() => Promise.resolve({ default: makeEntry({}) })));

    const { runtime, store } = await boot();

    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();
    expect(foreignReadReachesMain()).toBe(true);

    // Nothing of main's is mid-flight, so the unload drops the id outright —
    // gate, phase, data store and the announced grants with them.
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    // A load for the same id with no fresh announce starts from no grants.
    // Main re-announces before every push it sends, so the only way to reach
    // here is an id whose recorded grants are genuinely stale.
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(foreignReadReachesMain()).toBe(false);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // Main's reload sequence for a replacement whose manifest changed its
  // access list: grant A becomes grant B. Shape taken from section 9 — the
  // replacement instance's Phase A/B lands while epoch 1's deactivate() is
  // still in flight, which is what leaves the old descriptor on record for
  // the reload's load half to consult.
  it("gives a reloaded plugin the grants announced for the new instance, not the old descriptor's", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blocked = deferred();
    const entryV1 = makeEntry({ deactivate: () => blocked.promise });
    const entryV2 = makeEntry({});
    const modules = [{ default: entryV1 }, { default: entryV2 }];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    // Epoch 1: the plugin is announced, loaded and activated with grant A.
    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 1), access: [GRANT] },
    });
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    // Epoch 2 of the same id, with a different manifest: grant B replaces
    // grant A. It comes up while epoch 1's deactivate() is still blocked, so
    // the queued unload leaves the id's bookkeeping alone when it resumes.
    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT_B], epoch: 2 },
    });
    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 2), access: [GRANT_B] },
    });

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    blocked.resolve();
    await vi.waitFor(() => expect(ackedGenerations()).toEqual([1, 2]));

    // Deactivating the replacement rebuilds the dormant gate and store from
    // the descriptor, which is the only place the reload's access list is
    // observable from outside.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();

    expect(foreignReadReachesMain(FOREIGN_KEY_B)).toBe(true);
    expect(foreignReadReachesMain()).toBe(false);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // The reload's unload half drops a dormant id's bookkeeping outright, the
  // announced grants with it. The load half that follows is the same
  // reload — main announced those grants for the instance it is pushing, so
  // they have to survive the gap rather than leave the new gate empty until
  // the next PLUGIN_ACTIVATED.
  it("keeps the announced grants across a reload of a dormant plugin", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const modules = [{ default: makeEntry({}) }, { default: makeEntry({}) }];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    // Announced and loaded, never activated — main's activation attempt ended
    // in a teardown, so the id is back to dormant ("loaded") with the
    // announced grants still on record.
    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();
    expect(foreignReadReachesMain()).toBe(true);

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(ackedGenerations()).toEqual([1, 2]);
    expect(foreignReadReachesMain()).toBe(true);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // Same loss, reached from the other side: the plugin is active when the
  // reload lands and no re-announce came with the push, so teardownPlugin
  // demotes it to "loaded" before the unload half finishes — which is the
  // condition that drops the id's bookkeeping. The grants have to survive that
  // too.
  it("keeps the announced grants across a reload of an active plugin that was not re-announced", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const modules = [{ default: makeEntry({}) }, { default: makeEntry({}) }];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 1), access: [GRANT] },
    });
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(ackedGenerations()).toEqual([1, 2]);
    expect(foreignReadReachesMain()).toBe(true);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // No reload involved: main announced a new access list for an id the
  // renderer already has a descriptor for, and that activation was torn down
  // again. The dormant gate is rebuilt from the descriptor, so the descriptor
  // has to have moved to the announced list.
  it("rebuilds the dormant gate from the announced list after an activation that was torn down", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn());
    vi.mocked(ipc.invoke).mockResolvedValue({
      activePlugins: [],
      pluginPaths: { [PLUGIN]: PLUGIN_PATH },
      installedPlugins: [{ pluginId: PLUGIN, access: [GRANT] }],
    });

    const { runtime, store } = await boot();
    expect(foreignReadReachesMain()).toBe(true);

    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT_B], epoch: 1 },
    });
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();

    expect(foreignReadReachesMain(FOREIGN_KEY_B)).toBe(true);
    expect(foreignReadReachesMain()).toBe(false);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // The descriptor is still the fallback: main has announced nothing for this
  // id in this process, so the boot snapshot's manifest grants are the only
  // list there is. The snapshot carries no renderer path (main omits the key
  // when the manifest declares none), so boot imports nothing and the load
  // push below is the first time this id gets an entry — which is what keeps
  // the descriptor on record for the load to read.
  it("keeps a never-announced plugin's descriptor grants across a post-boot load", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const importFn = vi.fn().mockResolvedValue({ default: makeEntry({}) });
    setRendererImport(importFn);
    vi.mocked(ipc.invoke).mockResolvedValue({
      activePlugins: [],
      pluginPaths: { [PLUGIN]: PLUGIN_PATH },
      installedPlugins: [{ pluginId: PLUGIN, access: [GRANT] }],
    });

    const { runtime, store } = await boot();
    expect(importFn).not.toHaveBeenCalled();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    expect(ackedGenerations()).toEqual([1]);

    // Rebuilds the gate from the descriptor the load recorded: an empty
    // access list here would mean the load dropped the manifest's grants.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();

    expect(foreignReadReachesMain()).toBe(true);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // A renderer that missed the announce: PLUGIN_ACTIVATED is the first thing
  // it hears about this activation cycle, and it carries grants the boot
  // descriptor does not have. The ACTIVATED branch has to re-point the
  // descriptor on its own — nothing else will, and the next deactivation
  // rebuilds the dormant gate from it.
  it("rebuilds the dormant gate from an activation that arrived without an announce", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(vi.fn());
    vi.mocked(ipc.invoke).mockResolvedValue({
      activePlugins: [],
      pluginPaths: { [PLUGIN]: PLUGIN_PATH },
      installedPlugins: [{ pluginId: PLUGIN, access: [GRANT] }],
    });

    const { runtime, store } = await boot();
    expect(foreignReadReachesMain()).toBe(true);

    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 1), access: [GRANT_B] },
    });
    await settle();

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();

    expect(foreignReadReachesMain(FOREIGN_KEY_B)).toBe(true);
    expect(foreignReadReachesMain()).toBe(false);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });
});

// ---------------------------------------------------------------------------
// 12. retaining the previous bundle's UI across a reload
//
// Main's reload() retires the old instance before it installs the new one, so
// the PLUGIN_DEACTIVATED it broadcasts lands long before the entry push. That
// one carries reason "reload", which tells the renderer to keep the plugin's
// contributions mounted: the staged load then either commits the
// replacement's in a single tick, or — on a broken rebuild — reports the
// failure and leaves the UI that was working exactly where it was.
// ---------------------------------------------------------------------------

// Spelled out rather than built from PAGE_ID: provide() takes `page:${string}`,
// and a template literal built from a const only widens to string.
const PAGE_ID = "reload-view";
const PAGE_TAG = "page:reload-view";

// A toolbar slot and a page, so a reload is observed through both kinds of
// contribution: slots compose, page tags are single-entry and first-wins.
function provideSlotAndPage(
  component: () => null
): (reg: RendererRegistrar<never>) => undefined {
  return (reg) => {
    reg.provide(SLOT, component, { mode: "append" });
    reg.provide(PAGE_TAG, component, {
      nav: { scope: "repository-tabs", label: "Reload view", icon: "GitIcon" },
    });
    return undefined;
  };
}

function slotComponents(): unknown[] {
  return contributionRegistry.get(SLOT).map((e) => e.component);
}

function pageComponent(): unknown {
  return contributionRegistry.getPage(PLUGIN, PAGE_ID)?.component;
}

const ComponentV1: () => null = () => null;
const ComponentV2: () => null = () => null;
const ComponentV3: () => null = () => null;

describe('PLUGIN_DEACTIVATED with reason "reload"', () => {
  it("leaves the contributions mounted while still disposing the bridge, the port and the store", async () => {
    const entryV1 = makeEntry({
      register: provideSlotAndPage(ComponentV1),
      activate: vi.fn(),
      deactivate: vi.fn(),
    });
    setRendererImport(vi.fn(() => Promise.resolve({ default: entryV1 })));

    const { runtime, store } = await boot();

    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 1), access: [GRANT] },
    });
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);
    const port = fakePort();
    setPluginPortLive(PLUGIN, port);
    const storeBefore = getPluginDataStore(PLUGIN);

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });

    // Synchronous half, before any await: the UI stays, everything else goes.
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);
    expect(isActivated(PLUGIN)).toBe(false);
    expect(getPluginBridge(PLUGIN)).toBeNull();

    await settle();

    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);
    expect(bridgeDisposeCount()).toBe(1);
    expect(getPluginPortSnapshot(PLUGIN)).toBeNull();
    expect(port.dispose).toHaveBeenCalledTimes(1);
    // A fresh store and a gate rebuilt from the descriptor's grants — the
    // retained contributions address a dormant plugin, not a live one.
    const storeAfter = getPluginDataStore(PLUGIN);
    expect(storeAfter).not.toBeNull();
    expect(storeAfter).not.toBe(storeBefore);
    expect(foreignReadReachesMain()).toBe(true);

    await runtime.shutdown();
  });

  it("swaps v1 for v2 with no empty state in between", async () => {
    const modules = [
      { default: makeEntry({ register: provideSlotAndPage(ComponentV1) }) },
      { default: makeEntry({ register: provideSlotAndPage(ComponentV2) }) },
    ];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    expect(slotComponents()).toEqual([ComponentV1]);

    // What a mounted OverridableSlot does: re-read the tag on every notify.
    const seen: unknown[][] = [];
    const sub = contributionRegistry.subscribe(SLOT, () => {
      seen.push(slotComponents());
    });

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();
    // Nothing changed for the slot, so nothing was notified.
    expect(seen).toEqual([]);

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // One notification, already holding v2: the dispose and the re-provide
    // happened in the same tick, so a subscriber never rendered an empty slot.
    expect(seen).toEqual([[ComponentV2]]);
    expect(pageComponent()).toBe(ComponentV2);
    expect(ackedGenerations()).toEqual([1, 2]);

    sub.dispose();
    await runtime.shutdown();
  });

  it("keeps v1 mounted and reports stage import when the rebuild cannot be imported", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entryV1 = makeEntry({ register: provideSlotAndPage(ComponentV1) });
    setRendererImport(
      vi.fn((url: string) =>
        url === entryUrl(2)
          ? Promise.reject(new Error("rebuild blew up"))
          : Promise.resolve({ default: entryV1 })
      )
    );

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "import" })
    );
    expect(ackedGenerations()).toEqual([1]);
    expect(getEntry(PLUGIN)).toBeNull();
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("keeps v1 mounted while the rebuild's import hangs, and when it times out", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entryV1 = makeEntry({ register: provideSlotAndPage(ComponentV1) });
    // opts.importFn replaces timedImport wholesale, so the loader's import
    // ceiling cannot fire here. The hung import is held open instead and then
    // rejected with the error that ceiling produces — which is all the rest
    // of the loader ever sees of a timeout.
    let timeOutRebuild: (err: Error) => void = () => {};
    setRendererImport(
      vi.fn((url: string) =>
        url === entryUrl(2)
          ? new Promise((_resolve, reject) => {
              timeOutRebuild = reject;
            })
          : Promise.resolve({ default: entryV1 })
      )
    );

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // Still hung: no ack, no error, and the previous UI is untouched.
    expect(ackedGenerations()).toEqual([1]);
    expect(slotComponents()).toEqual([ComponentV1]);

    timeOutRebuild(new Error("import timed out after 5000ms"));
    await vi.waitFor(() =>
      expect(ipc.send).toHaveBeenCalledWith(
        ipcEvent.PLUGIN_RENDERER_ERROR,
        expect.objectContaining({ pluginId: PLUGIN, stage: "import" })
      )
    );

    expect(ackedGenerations()).toEqual([1]);
    expect(getEntry(PLUGIN)).toBeNull();
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("keeps v1 mounted and reports stage brand-check when the rebuild's default export is not an entry", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entryV1 = makeEntry({ register: provideSlotAndPage(ComponentV1) });
    setRendererImport(
      vi.fn((url: string) =>
        url === entryUrl(2)
          ? Promise.resolve({ default: {} })
          : Promise.resolve({ default: entryV1 })
      )
    );

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "brand-check" })
    );
    expect(ackedGenerations()).toEqual([1]);
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("mounts nothing from a rebuild whose register() throws after one provide()", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entryV1 = makeEntry({ register: provideSlotAndPage(ComponentV1) });
    const entryV2 = makeEntry({
      register: (reg: RendererRegistrar<never>) => {
        reg.provide(SLOT, ComponentV2, { mode: "append" });
        throw new Error("register blew up");
      },
    });
    const modules = [{ default: entryV1 }, { default: entryV2 }];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "register" })
    );
    expect(ackedGenerations()).toEqual([1]);
    expect(getEntry(PLUGIN)).toBeNull();
    // The provide() that ran before the throw was buffered, never committed.
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("lets the rebuild reclaim a page tag the previous bundle owned", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const modules = [
      { default: makeEntry({ register: provideSlotAndPage(ComponentV1) }) },
      { default: makeEntry({ register: provideSlotAndPage(ComponentV2) }) },
    ];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // Page tags are first-wins, so the commit has to free v1's before v2
    // claims it — otherwise v2's page is rejected as a duplicate and the
    // reloaded plugin keeps rendering the old body.
    expect(contributionRegistry.get(PAGE_TAG)).toHaveLength(1);
    expect(pageComponent()).toBe(ComponentV2);
    expect(
      errorSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("duplicate page tag")
      )
    ).toHaveLength(0);

    errorSpy.mockRestore();
    await runtime.shutdown();
  });

  it("never mounts a staged contribution the plugin disposed inside register()", async () => {
    const Transient: () => null = () => null;
    const entryV2 = makeEntry({
      register: (reg: RendererRegistrar<never>) => {
        reg.provide(SLOT, ComponentV2, { mode: "append" });
        reg.provide(SLOT, Transient, { mode: "append" }).dispose();
        return undefined;
      },
    });
    const modules = [
      { default: makeEntry({ register: provideSlotAndPage(ComponentV1) }) },
      { default: entryV2 },
    ];
    setRendererImport(vi.fn(() => Promise.resolve(modules.shift())));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    expect(slotComponents()).toEqual([ComponentV2]);
    expect(ackedGenerations()).toEqual([1, 2]);

    await runtime.shutdown();
  });

  it("parks an activation that lands mid-import and runs it after the commit, ack first", async () => {
    const order: string[] = [];
    const activateV1 = vi.fn();
    const activateV2 = vi.fn(() => {
      order.push("activate-v2");
    });
    const entryV1 = makeEntry({
      register: provideSlotAndPage(ComponentV1),
      activate: activateV1,
      deactivate: vi.fn(),
    });
    const entryV2 = makeEntry({
      register: provideSlotAndPage(ComponentV2),
      activate: activateV2,
    });
    let resolveRebuild: (mod: unknown) => void = () => {};
    setRendererImport(
      vi.fn((url: string) =>
        url === entryUrl(2)
          ? new Promise((resolve) => {
              resolveRebuild = resolve;
            })
          : Promise.resolve({ default: entryV1 })
      )
    );

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();
    expect(activateV1).toHaveBeenCalledTimes(1);

    vi.mocked(ipc.send).mockImplementation((channel: string) => {
      if (channel === ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED) {
        order.push("ack");
      }
    });

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();

    // The replacement instance comes up on main while the rebuild is still
    // importing. The entry is gone, so this parks rather than re-running v1.
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 2),
    });
    await settle();
    expect(activateV1).toHaveBeenCalledTimes(1);
    expect(activateV2).not.toHaveBeenCalled();
    expect(slotComponents()).toEqual([ComponentV1]);

    resolveRebuild({ default: entryV2 });
    await vi.waitFor(() => expect(activateV2).toHaveBeenCalledTimes(1));

    expect(activateV1).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["ack", "activate-v2"]);
    expect(slotComponents()).toEqual([ComponentV2]);
    expect(ackedGenerations()).toEqual([1, 2]);

    await runtime.shutdown();
  });

  // The terminal path is an unreasoned PLUGIN_DEACTIVATED and then the unload
  // push. The push alone cannot drop the retained UI: main emits one inside
  // retire() too, with no way to say which sequence it belongs to.
  it("disposes the retained contributions when an unreasoned deactivation follows a failed reload", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const entryV1 = makeEntry({ register: provideSlotAndPage(ComponentV1) });
    setRendererImport(
      vi.fn((url: string) =>
        url === entryUrl(2)
          ? Promise.reject(new Error("rebuild blew up"))
          : Promise.resolve({ default: entryV1 })
      )
    );

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    await settle();
    expect(slotComponents()).toEqual([ComponentV1]);

    // Main gave up and unlinked (or disabled) the plugin instead: an
    // unreasoned deactivation, then the unload push. Nothing is coming to
    // replace the retained UI, so it goes.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 2 });
    await settle();

    expect(slotComponents()).toEqual([]);
    expect(pageComponent()).toBeUndefined();
    // The phase was demoted by the reasoned teardown, so the unload also
    // dropped the id's gate, data store and recorded grants.
    expect(getPluginDataStore(PLUGIN)).toBeNull();

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  // Same inversion as the test above, reached from the other side: this unload
  // is the one retire() pushes, so it leaves the deferral alone.
  it("keeps the retained contributions when retire's unload push lands while the reasoned teardown is in flight", async () => {
    const blocked = deferred();
    const entryV1 = makeEntry({
      register: provideSlotAndPage(ComponentV1),
      activate: vi.fn(),
      deactivate: () => blocked.promise,
    });
    setRendererImport(vi.fn(() => Promise.resolve({ default: entryV1 })));

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/activated",
      payload: activatedPayload(PLUGIN, 1),
    });
    await settle();

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    // The unload adopted the reasoned teardown, which is still inside
    // deactivate(). The deferral is still pending, so the UI stays.
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(pageComponent()).toBe(ComponentV1);

    blocked.resolve();
    await settle();
    expect(slotComponents()).toEqual([ComponentV1]);

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    await settle();
    expect(slotComponents()).toEqual([]);
    expect(pageComponent()).toBeUndefined();

    await runtime.shutdown();
  });

  it("keeps only the last rebuild's contributions when two reloads queue up", async () => {
    const entryV1 = makeEntry({ register: provideSlotAndPage(ComponentV1) });
    const entryV2 = makeEntry({ register: provideSlotAndPage(ComponentV2) });
    const entryV3 = makeEntry({ register: provideSlotAndPage(ComponentV3) });
    let resolveV2: (mod: unknown) => void = () => {};
    setRendererImport(
      vi.fn((url: string) => {
        if (url === entryUrl(2)) {
          return new Promise((resolve) => {
            resolveV2 = resolve;
          });
        }
        if (url === entryUrl(3)) return Promise.resolve({ default: entryV3 });
        return Promise.resolve({ default: entryV1 });
      })
    );

    const { runtime, store } = await boot();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "load",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 1,
    });
    await settle();
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN, reason: "reload" },
    });
    await settle();

    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 2,
    });
    pushEntryMessage({
      pluginId: PLUGIN,
      action: "reload",
      renderer: RENDERER,
      pluginPath: PLUGIN_PATH,
      generation: 3,
    });
    await settle();

    // Generation 3 is queued behind generation 2's import, so v1 is still
    // what the host renders.
    expect(slotComponents()).toEqual([ComponentV1]);
    expect(ackedGenerations()).toEqual([1]);

    resolveV2({ default: entryV2 });
    await vi.waitFor(() => expect(ackedGenerations()).toEqual([1, 2, 3]));

    expect(slotComponents()).toEqual([ComponentV3]);
    expect(pageComponent()).toBe(ComponentV3);

    await runtime.shutdown();
  });
});

// Trap: main's reload() emits an unlabelled unload push right after the
// reasoned PLUGIN_DEACTIVATED, so retained contributions may be disposed only
// by the replacement's commit or by an unreasoned deactivation. Asserting end
// state alone would miss a push that disposes them.

type BootedStore = Awaited<ReturnType<typeof boot>>["store"];

// Hands out one queued outcome per import, in push order: a module object
// resolves, an Error rejects the way a broken rebuild does.
function importQueue(items: readonly unknown[]): () => Promise<unknown> {
  const queue = [...items];
  return () => {
    const next = queue.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
}

function entryV(component: () => null): { default: unknown } {
  return { default: makeEntry({ register: provideSlotAndPage(component) }) };
}

function pushEntry(action: string, generation: number): void {
  pushEntryMessage({
    pluginId: PLUGIN,
    action,
    renderer: RENDERER,
    pluginPath: PLUGIN_PATH,
    generation,
  });
}

// retire(id, { reason: "reload" }): the reasoned broadcast, then the unload.
function retireForReload(store: BootedStore, generation: number): void {
  store.dispatch({
    type: "plugins/deactivated",
    payload: { pluginId: PLUGIN, reason: "reload" },
  });
  pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation });
}

// Every checkpoint between retire's unload push and the next commit. Asserting
// only the end state would not catch a push that disposes the contributions,
// because the commit behind it registers the replacement alone either way —
// so the retained UI has to be pinned at each step of the sequence.
function expectStillMounted(component: () => null): void {
  expect(slotComponents()).toEqual([component]);
  expect(pageComponent()).toBe(component);
}

// Phase A/B for the replacement instance, which main runs before the entry
// push that carries the rebuilt bundle.
function announceAndActivate(store: BootedStore, epoch: number): void {
  store.dispatch({
    type: "plugins/accessAnnounce",
    payload: { pluginId: PLUGIN, access: [], epoch },
  });
  store.dispatch({
    type: "plugins/activated",
    payload: activatedPayload(PLUGIN, epoch),
  });
}

describe("retire's unload push during a reasoned reload", () => {
  it("keeps v1 mounted when the rebuild cannot be imported", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(
      vi.fn(importQueue([entryV(ComponentV1), new Error("rebuild blew up")]))
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);

    retireForReload(store, 1);
    // Synchronous half of the reasoned teardown: the UI is deliberately kept.
    expectStillMounted(ComponentV1);
    await settle();
    // The push main could not label landed, and the UI survived it.
    expectStillMounted(ComponentV1);

    announceAndActivate(store, 2);
    expectStillMounted(ComponentV1);
    pushEntry("reload", 2);
    await settle();

    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "import" })
    );
    expect(ackedGenerations()).toEqual([1]);
    expect(getEntry(PLUGIN)).toBeNull();
    expectStillMounted(ComponentV1);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("swaps v1 for v2 with no empty state in between across the whole sequence", async () => {
    const deactivateV1 = vi.fn();
    setRendererImport(
      vi.fn(
        importQueue([
          {
            default: makeEntry({
              register: provideSlotAndPage(ComponentV1),
              deactivate: deactivateV1,
            }),
          },
          entryV(ComponentV2),
        ])
      )
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);

    // What a mounted OverridableSlot does: re-read the tag on every notify.
    const seen: unknown[][] = [];
    const sub = contributionRegistry.subscribe(SLOT, () => {
      seen.push(slotComponents());
    });

    retireForReload(store, 1);
    await settle();
    expect(deactivateV1).toHaveBeenCalledTimes(1);
    // Nothing changed for the slot, so nothing was notified — and the entries
    // retire's unload push used to drop are still the ones on record.
    expect(seen).toEqual([]);
    expectStillMounted(ComponentV1);

    announceAndActivate(store, 2);
    expectStillMounted(ComponentV1);
    pushEntry("reload", 2);
    await settle();

    // One notification, already holding v2 — the dispose and the re-provide
    // land in the same tick, so no subscriber ever saw an empty list.
    expect(seen).toEqual([[ComponentV2]]);
    expect(slotComponents()).toEqual([ComponentV2]);
    expect(pageComponent()).toBe(ComponentV2);
    expect(ackedGenerations()).toEqual([1, 2]);

    sub.dispose();
    await runtime.shutdown();
  });

  it("registers a load arriving after a failed reload over the retained UI, not beside it", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setRendererImport(
      vi.fn(
        importQueue([
          entryV(ComponentV1),
          new Error("rebuild blew up"),
          entryV(ComponentV3),
        ])
      )
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expectStillMounted(ComponentV1);

    retireForReload(store, 1);
    await settle();
    // Checkpoint after retire's unload push.
    expectStillMounted(ComponentV1);
    announceAndActivate(store, 2);
    // Checkpoint after the replacement instance's Phase A/B.
    expectStillMounted(ComponentV1);
    pushEntry("reload", 2);
    await settle();
    // Checkpoint after the rebuild failed to import.
    expectStillMounted(ComponentV1);

    // Generation 2 never acked, so main sends the next rebuild as a load.
    retireForReload(store, 2);
    await settle();
    // Checkpoint after the second sequence's unload push.
    expectStillMounted(ComponentV1);
    announceAndActivate(store, 3);
    // Checkpoint after the third instance's Phase A/B — still nothing has
    // replaced v1, and nothing is allowed to have removed it either.
    expectStillMounted(ComponentV1);

    pushEntry("load", 3);
    await settle();

    // Only the staged load's commit swaps it.
    expect(contributionRegistry.get(SLOT)).toHaveLength(1);
    expect(slotComponents()).toEqual([ComponentV3]);
    expect(contributionRegistry.get(PAGE_TAG)).toHaveLength(1);
    expect(pageComponent()).toBe(ComponentV3);
    expect(ackedGenerations()).toEqual([1, 3]);
    // Page tags are first-wins: v1's had to be freed in the same commit.
    expect(
      errorSpy.mock.calls.filter(
        (c) => typeof c[0] === "string" && c[0].includes("duplicate page tag")
      )
    ).toHaveLength(0);

    errorSpy.mockRestore();
    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("ends the deferral at the unreasoned deactivation when no rebuild follows", async () => {
    setRendererImport(
      vi.fn(importQueue([entryV(ComponentV1), entryV(ComponentV2)]))
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();

    // main's mount of the rebuild failed, so no entry push ever follows.
    retireForReload(store, 1);
    await settle();
    // The deferral doing its job: retire's unload push left the UI standing,
    // and nothing is coming to commit over it.
    expectStillMounted(ComponentV1);

    // The plugin is unlinked instead.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    // Synchronous: the unreasoned teardown both ends the deferral and disposes.
    expect(slotComponents()).toEqual([]);
    expect(pageComponent()).toBeUndefined();

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();
    expect(slotComponents()).toEqual([]);
    expect(pageComponent()).toBeUndefined();

    // Nothing stale is left deferred: a later load registers v2 once.
    announceAndActivate(store, 2);
    pushEntry("load", 2);
    await settle();

    expect(contributionRegistry.get(SLOT)).toHaveLength(1);
    expect(slotComponents()).toEqual([ComponentV2]);
    expect(ackedGenerations()).toEqual([1, 2]);

    await runtime.shutdown();
  });

  // Two whole retire sequences back-to-back: the second is queued while the
  // first rebuild is still importing, and that first import then fails. The
  // second rebuild therefore arrives as a load (generation 2 never acked).
  it("keeps one rebuild's contributions when a second sequence queues behind a failing one", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failRebuild: (err: Error) => void = () => {};
    setRendererImport(
      vi.fn((url: string) => {
        if (url === entryUrl(2)) {
          return new Promise((_resolve, reject) => {
            failRebuild = reject;
          });
        }
        if (url === entryUrl(3)) return Promise.resolve(entryV(ComponentV2));
        return Promise.resolve(entryV(ComponentV1));
      })
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();

    retireForReload(store, 1);
    await settle();
    expectStillMounted(ComponentV1);
    announceAndActivate(store, 2);
    pushEntry("reload", 2);
    await settle();
    // Generation 2's import is held open, so v1 is still what the host reads.
    expectStillMounted(ComponentV1);

    // main gives up on generation 2 and retires the plugin again for the next
    // rebuild; both messages queue behind the held import.
    retireForReload(store, 2);
    expectStillMounted(ComponentV1);
    announceAndActivate(store, 3);
    pushEntry("load", 3);
    await settle();
    expect(ackedGenerations()).toEqual([1]);
    expectStillMounted(ComponentV1);

    failRebuild(new Error("rebuild blew up"));
    await vi.waitFor(() => expect(ackedGenerations()).toEqual([1, 3]));

    expect(contributionRegistry.get(SLOT)).toHaveLength(1);
    expect(slotComponents()).toEqual([ComponentV2]);
    expect(contributionRegistry.get(PAGE_TAG)).toHaveLength(1);
    expect(pageComponent()).toBe(ComponentV2);

    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("parks the replacement's activation across the unload push and replays it after the commit, ack first", async () => {
    const order: string[] = [];
    const activateV1 = vi.fn();
    const activateV2 = vi.fn(() => {
      order.push("activate-v2");
    });
    const entryV1 = makeEntry({
      register: provideSlotAndPage(ComponentV1),
      activate: activateV1,
      deactivate: vi.fn(),
    });
    const entryV2 = makeEntry({
      register: provideSlotAndPage(ComponentV2),
      activate: activateV2,
    });
    let resolveRebuild: (mod: unknown) => void = () => {};
    setRendererImport(
      vi.fn((url: string) =>
        url === entryUrl(2)
          ? new Promise((resolve) => {
              resolveRebuild = resolve;
            })
          : Promise.resolve({ default: entryV1 })
      )
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expect(activateV1).toHaveBeenCalledTimes(1);

    vi.mocked(ipc.send).mockImplementation((channel: string) => {
      if (channel === ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED) {
        order.push("ack");
      }
    });

    retireForReload(store, 1);
    await settle();

    // The replacement instance comes up on main before the entry push. The
    // reasoned teardown already dropped the dead entry, so this parks instead
    // of re-running v1 against the new bridge.
    announceAndActivate(store, 2);
    pushEntry("reload", 2);
    await settle();
    expect(activateV1).toHaveBeenCalledTimes(1);
    expect(activateV2).not.toHaveBeenCalled();
    expect(slotComponents()).toEqual([ComponentV1]);

    resolveRebuild({ default: entryV2 });
    await vi.waitFor(() => expect(activateV2).toHaveBeenCalledTimes(1));

    expect(activateV1).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["ack", "activate-v2"]);
    expect(slotComponents()).toEqual([ComponentV2]);
    expect(ackedGenerations()).toEqual([1, 2]);

    await runtime.shutdown();
  });

  // The contributions left mounted still address this id, so the data plane
  // they read through has to outlive the unload push with them — a kept slot
  // whose store vanished renders as a failed plugin until the replacement
  // activates.
  it("keeps the dormant gate, store and announced grants across retire's unload push", async () => {
    setRendererImport(vi.fn(importQueue([entryV(ComponentV1)])));

    const { runtime, store } = await boot();

    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [GRANT], epoch: 1 },
    });
    pushEntry("load", 1);
    await settle();
    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 1), access: [GRANT] },
    });
    await settle();
    expect(isActivated(PLUGIN)).toBe(true);

    retireForReload(store, 1);
    await settle();

    expectStillMounted(ComponentV1);
    expect(getPluginDataStore(PLUGIN)).not.toBeNull();
    // Reads through the dormant gate the reasoned teardown rebuilt, so this
    // also pins that the announced grants were not dropped with the id.
    expect(foreignReadReachesMain()).toBe(true);

    await runtime.shutdown();
  });

  // Regression pin for the plain path, which this fix does not change: it
  // passes on the pre-fix revision too, by design.
  it("drops the UI on the unreasoned deactivation that precedes a disable's unload push", async () => {
    setRendererImport(vi.fn(importQueue([entryV(ComponentV1)])));

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expect(slotComponents()).toEqual([ComponentV1]);

    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    // Synchronous, before the unload push even arrives.
    expect(slotComponents()).toEqual([]);

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    expect(slotComponents()).toEqual([]);
    expect(pageComponent()).toBeUndefined();
    expect(getEntry(PLUGIN)).toBeNull();
    expect(getPluginDataStore(PLUGIN)).toBeNull();

    await runtime.shutdown();
  });
});

// Trap: an older rebuild's import can resolve after a newer cycle or a
// disable began, so a staged commit must check it is still the current cycle.

describe("overlapping reload cycles", () => {
  it("does not let a superseded rebuild commit when its import resolves late", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const activateV2 = vi.fn();
    const activateV3 = vi.fn();
    const entryV2 = makeEntry({
      register: provideSlotAndPage(ComponentV2),
      activate: activateV2,
    });
    const entryV3 = makeEntry({
      register: provideSlotAndPage(ComponentV3),
      activate: activateV3,
    });
    let resolveV2: (mod: unknown) => void = () => {};
    setRendererImport(
      vi.fn((url: string) => {
        if (url === entryUrl(2)) {
          return new Promise((resolve) => {
            resolveV2 = resolve;
          });
        }
        if (url === entryUrl(3)) return Promise.resolve({ default: entryV3 });
        return Promise.resolve(entryV(ComponentV1));
      })
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();

    const seen: unknown[][] = [];
    const sub = contributionRegistry.subscribe(SLOT, () => {
      seen.push(slotComponents());
    });

    retireForReload(store, 1);
    await settle();
    announceAndActivate(store, 2);
    pushEntry("reload", 2);
    await settle();
    expectStillMounted(ComponentV1);

    // A third cycle starts while generation 2 is still importing. Its version
    // string is what tells the two parked activations apart.
    retireForReload(store, 2);
    store.dispatch({
      type: "plugins/accessAnnounce",
      payload: { pluginId: PLUGIN, access: [], epoch: 3 },
    });
    store.dispatch({
      type: "plugins/activated",
      payload: { ...activatedPayload(PLUGIN, 3), version: "3.0.0" },
    });
    pushEntry("load", 3);

    // Generation 2's bundle arrives intact, but its cycle is gone.
    resolveV2({ default: entryV2 });
    await vi.waitFor(() => expect(ackedGenerations()).toEqual([1, 3]));

    expect(activateV2).not.toHaveBeenCalled();
    expect(contributionRegistry.get(SLOT)).toHaveLength(1);
    expect(slotComponents()).toEqual([ComponentV3]);
    expect(contributionRegistry.get(PAGE_TAG)).toHaveLength(1);
    expect(pageComponent()).toBe(ComponentV3);
    // One notification, straight from v1 to v3: the superseded bundle never
    // reached the registry, so it never took v1 down either.
    expect(seen).toEqual([[ComponentV3]]);
    expect(activateV3).toHaveBeenCalledTimes(1);
    expect(
      (activateV3.mock.calls[0][0] as { pluginVersion: string }).pluginVersion
    ).toBe("3.0.0");

    sub.dispose();
    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("mounts nothing from a staged import that resolves after the plugin was disabled", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let resolveV2: (mod: unknown) => void = () => {};
    setRendererImport(
      vi.fn((url: string) => {
        if (url === entryUrl(2)) {
          return new Promise((resolve) => {
            resolveV2 = resolve;
          });
        }
        if (url === entryUrl(3)) return Promise.resolve(entryV(ComponentV3));
        return Promise.resolve(entryV(ComponentV1));
      })
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();

    const seen: unknown[][] = [];
    const sub = contributionRegistry.subscribe(SLOT, () => {
      seen.push(slotComponents());
    });

    retireForReload(store, 1);
    await settle();
    announceAndActivate(store, 2);
    pushEntry("reload", 2);
    await settle();
    expectStillMounted(ComponentV1);

    // Disabled mid-rebuild: an unreasoned deactivation, then its unload push.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    expect(slotComponents()).toEqual([]);
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 2 });

    resolveV2(entryV(ComponentV2));
    await settle();

    expect(slotComponents()).toEqual([]);
    expect(pageComponent()).toBeUndefined();
    expect(getEntry(PLUGIN)).toBeNull();
    expect(ackedGenerations()).toEqual([1]);
    // Emptied once, at the deactivation; the late bundle never refilled it.
    expect(seen).toEqual([[]]);

    // The deferral went with the deactivation, so the next cycle behaves
    // normally: one commit, and a plain unload drops it again.
    announceAndActivate(store, 3);
    pushEntry("load", 3);
    await settle();
    expect(contributionRegistry.get(SLOT)).toHaveLength(1);
    expect(slotComponents()).toEqual([ComponentV3]);

    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 3 });
    await settle();
    expect(slotComponents()).toEqual([]);

    sub.dispose();
    warnSpy.mockRestore();
    await runtime.shutdown();
  });

  it("commits normally after either kind of teardown", async () => {
    setRendererImport(
      vi.fn((url: string) => {
        if (url === entryUrl(2)) return Promise.resolve(entryV(ComponentV2));
        if (url === entryUrl(3)) return Promise.resolve(entryV(ComponentV3));
        return Promise.resolve(entryV(ComponentV1));
      })
    );

    const { runtime, store } = await boot();

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expectStillMounted(ComponentV1);

    // The unreasoned teardown bumps the cycle too, so the load behind it has
    // to capture the new token — otherwise nothing would commit again.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();
    announceAndActivate(store, 2);
    pushEntry("load", 2);
    await settle();
    expectStillMounted(ComponentV2);

    retireForReload(store, 2);
    await settle();
    announceAndActivate(store, 3);
    pushEntry("reload", 3);
    await settle();
    expectStillMounted(ComponentV3);

    expect(ackedGenerations()).toEqual([1, 2, 3]);

    await runtime.shutdown();
  });
});
