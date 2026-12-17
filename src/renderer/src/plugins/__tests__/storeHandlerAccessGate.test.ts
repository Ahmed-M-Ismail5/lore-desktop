// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for the per-label access gate in RendererPluginRuntime's
// handleStoreInvoke. Verifies that main-side store requests (get /
// subscribe) are denied when the caller's activation access grants lack
// the label's required grant, and allowed when present.

import { configureStore } from "@reduxjs/toolkit";
import { ipcEvent } from "@shared/ipcEvents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RendererIpcBridge } from "../RendererPluginRuntime";

// Mock storeFacadeSingleton so handleStoreInvoke can call getStoreLabelRegistry.
const mockGet = vi.fn().mockResolvedValue("mock-value");
const mockOn = vi.fn().mockReturnValue({ dispose: vi.fn() });

vi.mock("../storeFacadeSingleton", () => ({
  initStoreFacade: vi.fn(),
  getStoreLabelRegistry: () => ({
    get: mockGet,
    on: mockOn,
    dispose: vi.fn(),
  }),
}));

// Mock createRendererBridge so PLUGIN_ACTIVATED doesn't try to build a
// real bridge (which needs window.electron.ipcRenderer and a full store).
vi.mock("../rendererBridge", () => ({
  createRendererBridge: vi.fn(() => ({
    dispose: vi.fn(),
    repository: {},
  })),
}));

// Mock pluginBridgeRegistry so register/unregister don't fail.
vi.mock("../pluginBridgeRegistry", () => ({
  registerPluginBridge: vi.fn(),
  unregisterPluginBridge: vi.fn(() => ({ dispose: vi.fn() })),
}));

// Mock pluginPortRegistry so port slot operations don't fail.
vi.mock("../pluginPortRegistry", () => ({
  reservePluginPortSlot: vi.fn(),
  setPluginPortLive: vi.fn(),
  setPluginPortUnavailable: vi.fn(),
  clearPluginPort: vi.fn(),
  subscribePluginPort: vi.fn(),
}));

// Mock pluginPathRegistry.
vi.mock("../pluginPathRegistry", () => ({
  setPluginPaths: vi.fn(),
  setPluginPath: vi.fn(),
  removePluginPath: vi.fn(),
}));

// Mock pluginPort.
vi.mock("../pluginPort", () => ({
  createRendererPluginPort: vi.fn(),
}));

// Mock domains and runRendererCommand.
vi.mock("../domains", () => ({
  rendererDomains: [],
}));

vi.mock("../domains/runRendererCommand", () => ({
  runRendererCommand: vi.fn(),
}));

// Mock state actions and slices that the runtime imports.
vi.mock("../../state/actions/filesTreeLoadFile", () => ({
  filesTreeLoadFile: vi.fn(),
}));
vi.mock("../../state/actions/loreBranchPush", () => ({
  loreBranchPush: vi.fn(),
}));
vi.mock("../../state/actions/loreBranchSwitch", () => ({
  loreBranchSwitch: vi.fn(),
}));
vi.mock("../../state/slices/pluginContributionsSlice", () => ({
  contributionsRegistered: vi.fn((p) => ({ type: "contrib/reg", payload: p })),
  contributionsRemoved: vi.fn((p) => ({ type: "contrib/rem", payload: p })),
  contributionsUpdated: vi.fn((p) => ({ type: "contrib/upd", payload: p })),
}));

// Now import the runtime AFTER mocks are set up.
const {
  RendererPluginRuntime,
  PLUGIN_ACTIVATED_ACTION,
  PLUGIN_DEACTIVATED_ACTION,
} = await import("../RendererPluginRuntime");

type IpcOnHandler = (...args: unknown[]) => void;

function makeIpc(): RendererIpcBridge & {
  listeners: Record<string, IpcOnHandler[]>;
} {
  const listeners: Record<string, IpcOnHandler[]> = {};
  return {
    invoke: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(),
    on: vi.fn((channel: string, listener: IpcOnHandler) => {
      (listeners[channel] ??= []).push(listener);
    }),
    off: vi.fn(),
    listeners,
  };
}

function makeStoreWithMiddlewares(
  runtime: InstanceType<typeof RendererPluginRuntime>
) {
  return configureStore({
    reducer: (state = { x: 0 }) => state,
    middleware: (gdm) => gdm().concat(runtime.middlewares),
  });
}

// Fire a PLUGIN_STORE_INVOKE event through the IPC mock.
function fireStoreInvoke(
  ipc: ReturnType<typeof makeIpc>,
  payload: Record<string, unknown>
): void {
  const handlers = ipc.listeners[ipcEvent.PLUGIN_STORE_INVOKE];
  if (!handlers || handlers.length === 0) {
    throw new Error("no listener registered for PLUGIN_STORE_INVOKE");
  }
  handlers[0](payload);
}

// Find the reply sent via ipc.send for PLUGIN_STORE_REPLY with a given id.
function findStoreReply(
  ipc: ReturnType<typeof makeIpc>,
  id: number
): { id: number; result?: unknown; error?: string } | undefined {
  for (const call of ipc.send.mock.calls) {
    if (call[0] === ipcEvent.PLUGIN_STORE_REPLY) {
      const payload = call[1] as {
        id: number;
        result?: unknown;
        error?: string;
      };
      if (payload.id === id) return payload;
    }
  }
  return undefined;
}

const TEST_PLUGIN = "@test/gated-plugin";
const TEST_LABEL = "repository.branches";

describe("handleStoreInvoke access gate", () => {
  let ipc: ReturnType<typeof makeIpc>;
  let runtime: InstanceType<typeof RendererPluginRuntime>;

  beforeEach(async () => {
    ipc = makeIpc();
    runtime = new RendererPluginRuntime({ ipcRenderer: ipc });
    const store = makeStoreWithMiddlewares(runtime);
    runtime.bindStore(store);

    // Start the runtime to install IPC listeners.
    await runtime.start();

    mockGet.mockClear();
    mockOn.mockClear();
    ipc.send.mockClear();
  });

  afterEach(async () => {
    await runtime.shutdown();
  });

  // -- get ----------------------------------------------------------------

  it("denies get when plugin lacks the required data grant", async () => {
    // Activate plugin WITHOUT data:repository.branches grant.
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["events:repository.opened"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 1,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 1);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("denied");
    expect(reply!.error).toContain(TEST_PLUGIN);
    expect(reply!.result).toBeUndefined();
    // Registry must NOT be called.
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("allows get when plugin has the required data grant", async () => {
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.branches"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 2,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 2);
    expect(reply).toBeDefined();
    expect(reply!.error).toBeUndefined();
    expect(reply!.result).toBe("mock-value");
    expect(mockGet).toHaveBeenCalledWith(TEST_LABEL, undefined);
  });

  it("allows get when plugin has a wildcard data grant covering the label", async () => {
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.*"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 3,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
    });
    await Promise.resolve();

    expect(mockGet).toHaveBeenCalled();
  });

  // -- subscribe ----------------------------------------------------------

  it("denies subscribe when plugin lacks the required data grant", async () => {
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["events:repository.opened"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 4,
      op: "subscribe",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
      subscriptionId: "sub-1",
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 4);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("denied");
    expect(reply!.error).toContain(TEST_PLUGIN);
    expect(reply!.result).toBeUndefined();
    expect(mockOn).not.toHaveBeenCalled();
  });

  it("allows subscribe when plugin has the required data grant", async () => {
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.branches"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 5,
      op: "subscribe",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
      subscriptionId: "sub-2",
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 5);
    expect(reply).toBeDefined();
    expect(reply!.error).toBeUndefined();
    expect(reply!.result).toBe("sub-2");
    expect(mockOn).toHaveBeenCalled();
  });

  // -- envelope escalation ------------------------------------------------

  it("ignores access on the envelope — inflated envelope cannot escalate", async () => {
    // Activate plugin WITHOUT the data grant.
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["events:repository.opened"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    ipc.send.mockClear();

    // Send an envelope that claims to have the grant — must be ignored.
    fireStoreInvoke(ipc, {
      id: 6,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
      access: ["data:repository.branches"],
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 6);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("denied");
    expect(mockGet).not.toHaveBeenCalled();
  });

  // -- deactivation -------------------------------------------------------

  it("denies after plugin is deactivated", async () => {
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.branches"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });

    runtime.store!.dispatch({
      type: PLUGIN_DEACTIVATED_ACTION,
      payload: { pluginId: TEST_PLUGIN },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 7,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 7);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("not active");
    expect(mockGet).not.toHaveBeenCalled();
  });

  // -- activating (mid-activation window) ---------------------------------

  it("admits get from a plugin in the 'activating' phase (announce only, not yet activated)", async () => {
    // Dispatch only the announce — this sets phase to "activating" without
    // promoting to "active". Simulates a host-key data.get() from inside
    // activate().
    runtime.store!.dispatch({
      type: "plugins/accessAnnounce",
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.branches"],
        epoch: 1,
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 20,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 20);
    expect(reply).toBeDefined();
    expect(reply!.error).toBeUndefined();
    expect(reply!.result).toBe("mock-value");
    expect(mockGet).toHaveBeenCalledWith(TEST_LABEL, undefined);
  });

  it("admits subscribe from a plugin in the 'activating' phase", async () => {
    runtime.store!.dispatch({
      type: "plugins/accessAnnounce",
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.branches"],
        epoch: 1,
      },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 21,
      op: "subscribe",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
      subscriptionId: "sub-activating",
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 21);
    expect(reply).toBeDefined();
    expect(reply!.error).toBeUndefined();
    expect(reply!.result).toBe("sub-activating");
    expect(mockOn).toHaveBeenCalled();
  });

  // -- loaded (dormant) ---------------------------------------------------

  it("denies get from a dormant plugin in the 'loaded' phase", async () => {
    // Activate then deactivate — deactivation resets phase to "loaded".
    runtime.store!.dispatch({
      type: PLUGIN_ACTIVATED_ACTION,
      payload: {
        pluginId: TEST_PLUGIN,
        access: ["data:repository.branches"],
        version: "0.1.0",
        source: "dev",
        trust: "unsigned",
      },
    });
    runtime.store!.dispatch({
      type: PLUGIN_DEACTIVATED_ACTION,
      payload: { pluginId: TEST_PLUGIN },
    });
    ipc.send.mockClear();

    fireStoreInvoke(ipc, {
      id: 22,
      op: "get",
      pluginId: TEST_PLUGIN,
      label: TEST_LABEL,
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 22);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("not active");
    expect(reply!.result).toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();
  });

  // -- unknown/never-activated pluginId -----------------------------------

  it("denies get from a never-activated pluginId", async () => {
    // No PLUGIN_ACTIVATED dispatch — the plugin is unknown.
    fireStoreInvoke(ipc, {
      id: 10,
      op: "get",
      pluginId: "@test/never-activated",
      label: "ungated.label",
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 10);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("not active");
    expect(reply!.result).toBeUndefined();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("denies subscribe from a never-activated pluginId", async () => {
    fireStoreInvoke(ipc, {
      id: 11,
      op: "subscribe",
      pluginId: "@test/never-activated",
      label: "ungated.label",
      subscriptionId: "sub-never",
    });
    await Promise.resolve();

    const reply = findStoreReply(ipc, 11);
    expect(reply).toBeDefined();
    expect(reply!.error).toContain("not active");
    expect(reply!.result).toBeUndefined();
    expect(mockOn).not.toHaveBeenCalled();
  });
});
