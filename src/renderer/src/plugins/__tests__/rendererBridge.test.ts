// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runRendererCommand } from "../domains/runRendererCommand";
import {
  __resetPluginPortRegistryForTests,
  setPluginPortLive,
} from "../pluginPortRegistry";
import { createRendererBridge } from "../rendererBridge";

import type * as runRendererCommandModule from "../domains/runRendererCommand";
import type { PluginPort } from "@lore-vcs/desktop-plugins-sdk";
import type { Mock } from "vitest";

vi.mock("../domains/runRendererCommand", async (importOriginal) => {
  const orig = (await importOriginal()) as typeof runRendererCommandModule;
  return {
    ...orig,
    findRendererCommand: vi.fn((key: string) => {
      if (key === "repository.switch") return () => undefined;
      return orig.findRendererCommand(key);
    }),
    runRendererCommand: vi.fn(orig.runRendererCommand),
  };
});

type BroadcastListener = (payload: {
  pluginId: string;
  eventType: string;
  payloads: unknown[];
}) => void;

interface MockIpcRenderer {
  invoke: Mock;
  on: Mock;
  // The `off`-equivalent returned by on() — tracked so tests can assert it
  // is invoked on dispose.
  removeListeners: Mock[];
  // Captured listeners keyed by channel.
  listeners: Record<string, BroadcastListener[]>;
  // Synthetic event used when firing broadcasts in tests.
  fireBroadcast(payload: {
    pluginId: string;
    eventType: string;
    payloads: unknown[];
  }): void;
}

function installMockIpc(): MockIpcRenderer {
  const listeners: Record<string, BroadcastListener[]> = {};
  const removeListeners: Mock[] = [];

  const on = vi.fn((channel: string, listener: BroadcastListener) => {
    const list = listeners[channel] ?? (listeners[channel] = []);
    list.push(listener);
    const remove = vi.fn(() => {
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    });
    removeListeners.push(remove);
    return remove;
  });

  const invoke = vi.fn(() => Promise.resolve(undefined));

  const mock: MockIpcRenderer = {
    invoke,
    on,
    removeListeners,
    listeners,
    fireBroadcast(payload) {
      const list = listeners[ipcEvent.PLUGIN_EVENT_BROADCAST] ?? [];
      for (const l of list) {
        l(payload);
      }
    },
  };

  // Mount into the jsdom window so production code picks it up via
  // window.electron.ipcRenderer.
  (
    globalThis as unknown as {
      window: {
        electron: { ipcRenderer: unknown };
      };
    }
  ).window.electron = { ipcRenderer: mock };

  return mock;
}

let ipc: MockIpcRenderer;

// Stand-in for the renderer's Redux store. The existing tests don't
// exercise `bridge.repository`, so the smallest object that satisfies
// the type-system contract is enough — `subscribe` returns a no-op
// unsubscribe function and `getState` returns an empty record. The
// actual repository-namespace tests use a real store.
function fakeStore(): Parameters<typeof createRendererBridge>[0]["store"] {
  return {
    subscribe: () => () => {},
    getState: () =>
      ({}) as unknown as Parameters<
        typeof createRendererBridge
      >[0]["store"] extends { getState: () => infer S }
        ? S
        : unknown,
    dispatch: ((action: unknown) => action) as unknown as Parameters<
      typeof createRendererBridge
    >[0]["store"]["dispatch"],
  } as unknown as Parameters<typeof createRendererBridge>[0]["store"];
}

beforeEach(() => {
  ipc = installMockIpc();
  __resetPluginPortRegistryForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// Stand-in PluginPort for the port-receive tests. The bridge consumes
// from this via subscribePluginPort; we control inbound delivery by
// invoking the captured handler directly. Mirrors the shape returned by
// createRendererPluginPort without needing a real MessagePort.
function makeStubPort(): {
  port: PluginPort;
  fireInbound(data: unknown): void;
  posts: unknown[];
  disposed: boolean;
} {
  let messageHandler: ((payload: unknown) => void) | null = null;
  const posts: unknown[] = [];
  let disposed = false;
  const port: PluginPort = {
    postMessage(payload) {
      posts.push(payload);
    },
    onMessage(handler) {
      messageHandler = handler;
      return {
        dispose() {
          if (messageHandler === handler) messageHandler = null;
        },
      };
    },
    dispose() {
      disposed = true;
      messageHandler = null;
    },
  };
  return {
    port,
    fireInbound(data) {
      messageHandler?.(data);
    },
    posts,
    get disposed() {
      return disposed;
    },
  };
}

describe("createRendererBridge (identity)", () => {
  it("exposes the pluginId passed in deps", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: [],
      store: fakeStore(),
    });
    expect(bridge.pluginId).toBe("@urc/hello");
  });

  it("installs exactly two broadcast listeners at construction (events + channel)", () => {
    createRendererBridge({
      pluginId: "@urc/hello",
      access: [],
      store: fakeStore(),
    });
    // Two on() calls: plugin:event broadcast and the plugin channel
    // (PLUGIN_MESSAGE_TO_RENDERER). Both are installed eagerly at bridge
    // construction so renderer-side fan-out works regardless of which
    // handlers the plugin subscribes.
    expect(ipc.on).toHaveBeenCalledTimes(2);
    expect(ipc.on).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_EVENT_BROADCAST,
      expect.any(Function)
    );
    expect(ipc.on).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_MESSAGE_TO_RENDERER,
      expect.any(Function)
    );
  });

  it("denies events.on for ungranted event types via GrantDenied", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    expect(() => bridge.events.on("file:closed", () => undefined)).toThrowError(
      /denied/
    );
  });
});

describe("createRendererBridge (events.on)", () => {
  it("throws synchronously when the eventType isn't granted", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    expect(() => bridge.events.on("file:closed", () => undefined)).toThrowError(
      /denied/
    );
  });

  // Regression sentinel: even with data grants, raw
  // `bridge.events.on("repository:branches:changed")` is NOT a valid path
  // unless explicitly granted. The access gate enforces this.
  it("rejects bridge.events.on('repository:branches:changed') without the events grant", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test",
      access: ["data:repository.*"],
      store: fakeStore(),
    });
    expect(() =>
      bridge.events.on("repository:branches:changed", () => undefined)
    ).toThrowError(/denied/);
  });

  it("subscribes via IPC and delivers broadcast events to the handler", async () => {
    ipc.invoke.mockResolvedValueOnce("sub-1");
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    const handler = vi.fn();
    bridge.events.on("file:opened", handler);
    // Let the subscribePromise resolve so the handler is registered.
    await vi.waitFor(() => {
      expect(ipc.invoke).toHaveBeenCalledWith(ipcEvent.PLUGIN_EVENT_SUBSCRIBE, {
        pluginId: "@urc/hello",
        eventType: "file:opened",
      });
    });
    // Flush the microtask queue by awaiting the invoke mock's resolved value.
    await Promise.resolve();
    await Promise.resolve();

    ipc.fireBroadcast({
      pluginId: "@urc/hello",
      eventType: "file:opened",
      subscriptionId: "sub-1",
      payloads: [{ path: "/x", name: "x" }],
    });
    expect(handler).toHaveBeenCalledWith([{ path: "/x", name: "x" }]);
  });

  it("does not invoke the handler when the broadcast targets a different pluginId", async () => {
    ipc.invoke.mockResolvedValueOnce("sub-1");
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    const handler = vi.fn();
    bridge.events.on("file:opened", handler);
    await Promise.resolve();
    await Promise.resolve();

    ipc.fireBroadcast({
      pluginId: "@urc/other",
      eventType: "file:opened",
      subscriptionId: "sub-1",
      payloads: [{ path: "/x", name: "x" }],
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("delivers a broadcast to exactly the subscription it is tagged with (prevents N^2 fan-out on multiple subs)", async () => {
    // First subscribe: main returns "sub-A"; second: "sub-B".
    ipc.invoke.mockResolvedValueOnce("sub-A").mockResolvedValueOnce("sub-B");
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    const handlerA = vi.fn();
    const handlerB = vi.fn();
    bridge.events.on("file:opened", handlerA);
    bridge.events.on("file:opened", handlerB);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    ipc.fireBroadcast({
      pluginId: "@urc/hello",
      eventType: "file:opened",
      subscriptionId: "sub-A",
      payloads: [{ path: "/x", name: "x" }],
    });
    expect(handlerA).toHaveBeenCalledTimes(1);
    expect(handlerB).not.toHaveBeenCalled();

    handlerA.mockClear();
    ipc.fireBroadcast({
      pluginId: "@urc/hello",
      eventType: "file:opened",
      subscriptionId: "sub-B",
      payloads: [{ path: "/y", name: "y" }],
    });
    expect(handlerA).not.toHaveBeenCalled();
    expect(handlerB).toHaveBeenCalledTimes(1);
  });

  it("returns a Disposable whose dispose unsubscribes over IPC", async () => {
    ipc.invoke.mockResolvedValueOnce("sub-7");
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    const d = bridge.events.on("file:opened", () => undefined);
    await Promise.resolve();
    await Promise.resolve();

    d.dispose();
    expect(ipc.invoke).toHaveBeenCalledWith(ipcEvent.PLUGIN_EVENT_UNSUBSCRIBE, {
      pluginId: "@urc/hello",
      subscriptionId: "sub-7",
    });
  });
});

describe("createRendererBridge (dispose)", () => {
  it("removes the broadcast listener and invokes the dispose channel", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: [],
      store: fakeStore(),
    });
    const removeFn = ipc.removeListeners[0];
    bridge.dispose();
    expect(removeFn).toHaveBeenCalled();
    expect(ipc.invoke).toHaveBeenCalledWith(ipcEvent.PLUGIN_BRIDGE_DISPOSE, {
      pluginId: "@urc/hello",
    });
  });

  it("log() after dispose throws", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: [],
      store: fakeStore(),
    });
    bridge.dispose();
    expect(() => bridge.log("info", ["late"])).toThrowError(
      /bridge has been disposed/
    );
  });
});

// Port-receive consumer paths. The bridge fans inbound PortMessage
// envelopes into the subscriptions the IPC broadcast path uses, so
// handler-side behavior is preserved across both.
describe("createRendererBridge (port-receive)", () => {
  it("delivers a port-message event:<type> batch as a single array call per matching subscription", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    const handler = vi.fn();
    const sub = bridge.events.on("file:opened", handler);
    // Wait for the subscribe round-trip so subscriptionId is populated.
    await Promise.resolve();
    await Promise.resolve();

    const stub = makeStubPort();
    setPluginPortLive("@urc/hello", stub.port);

    stub.fireInbound({
      channel: "event:file:opened",
      payloads: [{ path: "a.txt" }, { path: "b.txt" }],
      pluginId: "@urc/hello",
    });

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0]).toEqual([
      { path: "a.txt" },
      { path: "b.txt" },
    ]);

    sub.dispose();
    bridge.dispose();
  });

  it("ignores a malformed port message (no channel / payloads)", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: [],
      store: fakeStore(),
    });

    const stub = makeStubPort();
    setPluginPortLive("@urc/hello", stub.port);

    stub.fireInbound(null);
    stub.fireInbound({ channel: "event:x" });
    stub.fireInbound({ channel: "event:x", payloads: "not-an-array" });

    bridge.dispose();
  });

  it("shape sentinel: PortMessage.payloads[i] is a single application-event object, not a nested array", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    const eventHandler = vi.fn();
    const sub = bridge.events.on("file:opened", eventHandler);
    await Promise.resolve();
    await Promise.resolve();

    const stub = makeStubPort();
    setPluginPortLive("@urc/hello", stub.port);

    stub.fireInbound({
      channel: "event:file:opened",
      payloads: [{ path: "a" }, { path: "b" }],
      pluginId: "@urc/hello",
    });
    expect(eventHandler).toHaveBeenCalledTimes(1);
    const eventArg = eventHandler.mock.calls[0][0] as unknown[];
    expect(Array.isArray(eventArg)).toBe(true);
    expect(eventArg).toHaveLength(2);
    // payloads[0] is a single object, not a nested array.
    expect(Array.isArray(eventArg[0])).toBe(false);

    sub.dispose();
    bridge.dispose();
  });
});

// Every renderer transport routes its ipc.invoke through the shared
// helper, so a rejected wire-level invoke surfaces as a pluginId-tagged
// Error with `[<pluginId>] <operation>: <underlying message>` and
// `error.cause` populated. These tests pin that contract per transport so
// a future regression (e.g. a transport reverting to raw ipc.invoke)
// surfaces as a test failure rather than as silent string drift.
describe("createRendererBridge (helper error envelope per transport)", () => {
  // Capture the warn output the helper logs for fire-and-forget rejections.
  // The previous direct-invokeLogged pattern wrote to console.warn with a
  // ":failed" suffix that no longer applies — the helper writes the
  // wrapped Error.message directly.
  function spyOnWarn(): { calls: string[]; restore: () => void } {
    const calls: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      // helper.logger.warn passes a single string argument; subsequent
      // arguments would only appear from defensive usage. Capture the
      // first arg as the canonical message.
      calls.push(String(args[0] ?? ""));
    });
    return {
      calls,
      restore: () => spy.mockRestore(),
    };
  }

  it("events.subscribe (request/reply) wraps wire-level rejections", async () => {
    const underlying = new Error("dispatcher refused");
    ipc.invoke.mockRejectedValueOnce(underlying);
    const w = spyOnWarn();
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: ["events:file:opened"],
      store: fakeStore(),
    });
    // events.subscribe stages the handler via a fire-and-forget chain;
    // observe the rejection by waiting for the helper's warn log.
    bridge.events.on("file:opened", () => undefined);
    await vi.waitFor(() => {
      expect(
        w.calls.some(
          (m) => m === "[@urc/hello] events.subscribe: dispatcher refused"
        )
      ).toBe(true);
    });
    bridge.dispose();
    w.restore();
  });

  it("log.emit (fire-and-forget) logs pluginId-tagged warn on rejection", async () => {
    const underlying = new Error("disk full");
    ipc.invoke.mockRejectedValueOnce(underlying);
    const w = spyOnWarn();
    const bridge = createRendererBridge({
      pluginId: "@urc/hello",
      access: [],
      store: fakeStore(),
    });
    bridge.log("info", ["hello"]);
    await vi.waitFor(() => {
      expect(w.calls.some((m) => m === "[@urc/hello] log: disk full")).toBe(
        true
      );
    });
    bridge.dispose();
    w.restore();
  });
});

// Renderer-domain commands (e.g. "repository.switch") run in-process and
// must be gate-checked in startRun — the main-side channel is never hit.
describe("createRendererBridge (renderer-domain command gate)", () => {
  const mockedRunRendererCommand = vi.mocked(runRendererCommand);

  beforeEach(() => {
    mockedRunRendererCommand.mockClear();
  });

  it("denies renderer-domain commands when the call grant is missing", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test-denied",
      access: [],
      store: fakeStore(),
    });

    await expect(
      bridge.commands.call("repository.switch", { branch: "main" })
    ).rejects.toThrow(/denied/i);

    await expect(
      bridge.commands.call("repository.switch", { branch: "main" })
    ).rejects.toThrow("call:repository.switch");

    expect(mockedRunRendererCommand).not.toHaveBeenCalled();

    bridge.dispose();
  });

  it("allows renderer-domain commands when the call grant is present", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test-granted",
      access: ["call:repository.switch"],
      store: fakeStore(),
    });

    // The command itself will fail (fake store has no repo state), but the
    // gate must pass — runRendererCommand being called proves that.
    try {
      await bridge.commands.call("repository.switch", { branch: "main" });
    } catch {
      // Expected: the underlying command throws because the store is empty.
    }

    expect(mockedRunRendererCommand).toHaveBeenCalledTimes(1);

    bridge.dispose();
  });

  it("denies via stream() the same way as call()", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test-stream",
      access: ["data:repository.*"],
      store: fakeStore(),
    });

    const errorCb = vi.fn();
    const handle = bridge.commands.stream(
      "repository.switch",
      { branch: "main" },
      { error: errorCb }
    );

    await vi.waitFor(() => {
      expect(errorCb).toHaveBeenCalledTimes(1);
    });

    const err = errorCb.mock.calls[0][0] as Error;
    expect(err.message).toMatch(/denied/i);
    expect(err.message).toContain("call:repository.switch");
    expect(mockedRunRendererCommand).not.toHaveBeenCalled();

    handle.cancel();
    bridge.dispose();
  });
});

describe("createRendererBridge (data.get)", () => {
  it("rejects the Promise when access is denied (not a sync throw)", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test-data",
      access: ["data:repository.branches"],
      store: fakeStore(),
    });

    // Attempt to access a data label without grant.
    // The gate.check() throws synchronously, but data.get() wraps it
    // in a try-catch to return a rejected Promise instead.
    await expect(bridge.data.get("repository.commits")).rejects.toThrow(
      /denied/i
    );

    bridge.dispose();
  });

  it("denies repository.currentUser to a plugin without data:repository.currentUser", async () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test-data",
      access: ["data:repository.branches"],
      store: fakeStore(),
    });

    await expect(bridge.data.get("repository.currentUser")).rejects.toThrow(
      /denied.*data:repository\.currentUser/i
    );
    expect(() =>
      bridge.data.on("repository.currentUser", () => undefined)
    ).toThrow(/denied/i);

    bridge.dispose();
  });

  it("data.on() still throws synchronously when access is denied (deliberate asymmetry)", () => {
    const bridge = createRendererBridge({
      pluginId: "@urc/test-data",
      access: ["data:repository.branches"],
      store: fakeStore(),
    });

    // on() is synchronous and should throw immediately, not return a rejected Promise.
    // This is the deliberate asymmetry: get() returns rejected Promise, on() throws sync.
    expect(() => bridge.data.on("repository.commits", () => undefined)).toThrow(
      /denied/i
    );

    bridge.dispose();
  });
});
