// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for the pluginBridgeRegistryMiddleware's PLUGIN_PORT handoff path.
//
// @vitest-environment jsdom

import { ipcEvent } from "@shared/ipcEvents";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";

import {
  __resetPluginPortRegistryForTests,
  getPluginPortSnapshot,
} from "../../../plugins/pluginPortRegistry";
import {
  __resetPluginPortMiddlewareForTests,
  initPluginBridgeRegistryMiddleware,
  PLUGIN_ACTIVATED_ACTION,
  PLUGIN_DEACTIVATED_ACTION,
  setBridgeStore,
} from "../pluginBridgeRegistryMiddleware";

import type { AppStore } from "../../store";

type Listener = (...args: unknown[]) => void;

interface MockIpcRenderer {
  on: Mock;
  invoke: Mock;
  send: Mock;
  listeners: Record<string, Listener[]>;
  fire(channel: string, ...args: unknown[]): void;
}

function installMockIpc(): MockIpcRenderer {
  const listeners: Record<string, Listener[]> = {};
  const on = vi.fn((channel: string, listener: Listener) => {
    (listeners[channel] ??= []).push(listener);
    return vi.fn(() => {
      const list = listeners[channel];
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    });
  });
  const mock: MockIpcRenderer = {
    on,
    invoke: vi.fn(() => Promise.resolve(undefined)),
    send: vi.fn(),
    listeners,
    fire(channel, ...args) {
      const list = listeners[channel] ?? [];
      for (const l of list) l(...args);
    },
  };
  (
    globalThis as unknown as {
      window: { electron: { ipcRenderer: unknown } };
    }
  ).window.electron = { ipcRenderer: mock };
  return mock;
}

interface FakeStore {
  dispatch: Mock;
  getState: Mock;
}

function makeStore(): FakeStore {
  return {
    dispatch: vi.fn((action) => action),
    getState: vi.fn(() => ({})),
  };
}

let ipc: MockIpcRenderer;
let store: FakeStore;

beforeEach(() => {
  ipc = installMockIpc();
  store = makeStore();
  __resetPluginPortRegistryForTests();
  __resetPluginPortMiddlewareForTests();
  // Wire a fake store with the surface createRendererBridge needs
  // (subscribe + getState + dispatch). Production wiring happens in
  // src/renderer/src/state/store.ts after configureStore returns.
  setBridgeStore({
    subscribe: () => () => {},
    getState: () => ({}) as never,
    dispatch: ((action: unknown) => action) as never,
  } as unknown as AppStore);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Helper: fire the window.postMessage event the preload uses to forward
// PLUGIN_PORT IPC into the renderer's main world. Mirrors the
// `__pluginPortIpc` envelope shape from src/preload/index.ts.
function firePortHandoff(pluginId: string, ports: MessagePort[]): void {
  const ev = new MessageEvent("message", {
    data: { __pluginPortIpc: true, pluginId },
    ports,
  });
  window.dispatchEvent(ev);
}

describe("pluginBridgeRegistryMiddleware — port handoff", () => {
  it("PLUGIN_ACTIVATED then port-handoff window.message yields a live port within one IPC turn", () => {
    vi.useFakeTimers();
    const middleware = initPluginBridgeRegistryMiddleware();
    const next = vi.fn((action) => action);
    const step = middleware(store as never)(next);

    // The middleware initialises its IPC listeners on first invocation.
    step({ type: "@@INIT" });

    // Fire PLUGIN_ACTIVATED through the middleware via the IPC listener.
    ipc.fire(ipcEvent.PLUGIN_ACTIVATED, {
      pluginId: "@urc/hello",
      access: [],
      trust: "unsigned",
    });
    const activated = store.dispatch.mock.calls[0]?.[0];
    expect(activated).toEqual(
      expect.objectContaining({
        type: PLUGIN_ACTIVATED_ACTION,
      })
    );
    step(activated);

    // Slot is "pending" until the port handoff arrives.
    expect(getPluginPortSnapshot("@urc/hello")?.state).toBe("pending");

    // Preload forwards the IPC port via window.postMessage with a
    // transferList that preserves the MessagePort prototype.
    const channel = new MessageChannel();
    firePortHandoff("@urc/hello", [channel.port1]);

    const snapshot = getPluginPortSnapshot("@urc/hello");
    expect(snapshot?.state).toBe("live");
    expect(snapshot?.port).not.toBeNull();
  });

  it("ignores port-handoff window.message arriving without a transferred port (defensive)", () => {
    const middleware = initPluginBridgeRegistryMiddleware();
    const next = vi.fn((action) => action);
    const step = middleware(store as never)(next);
    step({ type: "@@INIT" });

    ipc.fire(ipcEvent.PLUGIN_ACTIVATED, {
      pluginId: "@urc/hello",
      access: [],
      trust: "unsigned",
    });
    step(store.dispatch.mock.calls[0][0]);

    // Empty ports array — nothing to attach.
    firePortHandoff("@urc/hello", []);

    // Slot stays pending.
    expect(getPluginPortSnapshot("@urc/hello")?.state).toBe("pending");
  });

  it("ignores window.message events not tagged with __pluginPortIpc", () => {
    const middleware = initPluginBridgeRegistryMiddleware();
    const next = vi.fn((action) => action);
    const step = middleware(store as never)(next);
    step({ type: "@@INIT" });

    ipc.fire(ipcEvent.PLUGIN_ACTIVATED, {
      pluginId: "@urc/hello",
      access: [],
      trust: "unsigned",
    });
    step(store.dispatch.mock.calls[0][0]);

    const channel = new MessageChannel();
    // Event without the __pluginPortIpc tag — must be ignored.
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { random: "stuff", pluginId: "@urc/hello" },
        ports: [channel.port1],
      })
    );

    expect(getPluginPortSnapshot("@urc/hello")?.state).toBe("pending");
  });

  it("5s timeout without a port marks slot unavailable + logs single labeled warning", () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const middleware = initPluginBridgeRegistryMiddleware();
    const next = vi.fn((action) => action);
    const step = middleware(store as never)(next);
    step({ type: "@@INIT" });

    ipc.fire(ipcEvent.PLUGIN_ACTIVATED, {
      pluginId: "@urc/hello",
      access: [],
      trust: "unsigned",
    });
    step(store.dispatch.mock.calls[0][0]);

    expect(getPluginPortSnapshot("@urc/hello")?.state).toBe("pending");

    vi.advanceTimersByTime(5000);

    expect(getPluginPortSnapshot("@urc/hello")?.state).toBe("unavailable");
    const fallbackWarns = warn.mock.calls.filter(
      (args) =>
        typeof args[0] === "string" &&
        args[0].includes("[plugins/transport]") &&
        args[0].includes("falling back to IPC")
    );
    expect(fallbackWarns).toHaveLength(1);
  });

  it("PLUGIN_DEACTIVATED clears the port slot and disposes any wrapped port", () => {
    vi.useFakeTimers();
    const middleware = initPluginBridgeRegistryMiddleware();
    const next = vi.fn((action) => action);
    const step = middleware(store as never)(next);
    step({ type: "@@INIT" });

    ipc.fire(ipcEvent.PLUGIN_ACTIVATED, {
      pluginId: "@urc/hello",
      access: [],
      trust: "unsigned",
    });
    step(store.dispatch.mock.calls[0][0]);

    const channel = new MessageChannel();
    firePortHandoff("@urc/hello", [channel.port1]);

    expect(getPluginPortSnapshot("@urc/hello")?.state).toBe("live");

    ipc.fire(ipcEvent.PLUGIN_DEACTIVATED, { pluginId: "@urc/hello" });
    const deactivated = store.dispatch.mock.calls.at(-1)?.[0] as {
      type: string;
    };
    expect(deactivated.type).toBe(PLUGIN_DEACTIVATED_ACTION);
    step(deactivated);

    expect(getPluginPortSnapshot("@urc/hello")).toBeNull();
  });
});
