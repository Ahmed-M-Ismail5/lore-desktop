// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Reverse-data loop between the RENDERER RUNTIME and the MAIN DATA MIRROR:
// a main-side plugin subscribes to a renderer-owned data key, receives
// values, and gets a terminal signal when the renderer plugin deactivates.
//
// SCOPE — what this file does and does NOT cover.
//
// Covered, for real, on both sides:
//   - RendererPluginRuntime + its Redux middleware + the renderer data
//     registry (real)
//   - MainDataMirror, including its subId/callId ownership checks (real)
//   - the rdata-sub-next / rdata-sub-end / rdata-get-reply SENDERS, which is
//     why this file exists: crossProcessDataMirror.test.ts hand-calls
//     mirror.handleSubEnd(...), proving the handler works but proving nothing
//     about whether anything ever CALLS it. The verb had zero production
//     senders while the suite was green.
//
// NOT covered — the IPC transport is FAKED:
//   createLoopWiring() routes the renderer's ipc.send(PLUGIN_MESSAGE_TO_MAIN)
//   straight into mirror.handleSubNext / handleSubEnd / handleGetReply. The
//   real main-side entry point, pluginChannel.ts `onInbound` (:1088,
//   registered :1351), is NOT in the path — neither its phase guard nor its
//   REVERSE_DATA_REPLY_KINDS exemption.
//
//   Falsified, not assumed: stubbing `onInbound` to return immediately leaves
//   all three tests in this file GREEN, while the renderer-owned-key test below fails. Do
//   not credit this file with protecting the inbound entry guard.
//
// The onInbound reply path IS covered by:
//   src/main/plugins/__tests__/deactivation.integration.test.ts
//   → describe("data.get of a renderer-owned key inside deactivate()
//     lands through onInbound")
//   which fires the reply through the real handler and fails when the
//   exemption is reverted.
//
// FILENAME IS STALE: this file is still called `reverseDataEndToEnd` but it
// is not end-to-end across processes. It should be renamed to
// `reverseDataRuntimeMirror.integration.test.ts`.

import { configureStore } from "@reduxjs/toolkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetRendererEntryRegistryForTests } from "../rendererEntryRegistry";

import type {
  MainDataMirror,
  SendChannelMessage,
} from "../../../../main/plugins/mainDataMirror";
import type { RendererIpcBridge } from "../RendererPluginRuntime";
import type {
  PluginChannelEnvelope,
  PluginChannelMessage,
} from "@shared/pluginChannel";

// electron-log is imported by mainDataMirror — mock it identically to
// crossProcessDataMirror.test.ts.
vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: fns, ...fns };
});

const { createMainDataMirror } =
  await import("../../../../main/plugins/mainDataMirror");
const { RendererPluginRuntime } = await import("../RendererPluginRuntime");
const { ipcEvent } = await import("@shared/ipcEvents");

// ---------------------------------------------------------------------------
// Fake IPC standing in for the main↔renderer transport.
//
// This SUBSTITUTES for the transport; it does not reproduce it. Direction 2
// below calls the mirror's handlers directly, so pluginChannel.ts `onInbound`
// — the real main-side entry point and the only phase guard on the inbound
// path — never runs. See the SCOPE note at the top of this file.
// ---------------------------------------------------------------------------

// The IPC bridge wires two directions:
//   1. Mirror → Renderer: mirror.sendChannelMessage(callerId, msg) delivers
//      to the runtime's PLUGIN_MESSAGE_TO_RENDERER listener as
//      { pluginId: callerId, message: msg }.
//   2. Renderer → Mirror: runtime's ipc.send(PLUGIN_MESSAGE_TO_MAIN,
//      { pluginId, message }) routes by message.kind into the mirror's
//      handleSubNext / handleSubEnd / handleGetReply, passing pluginId as
//      the callerId argument so the mirror's ownership checks are genuinely
//      exercised.

interface LoopWiring {
  ipc: RendererIpcBridge;
  mirror: MainDataMirror;
  mirrorSendChannelMessage: SendChannelMessage;
}

function createLoopWiring(): LoopWiring {
  // Registered listeners keyed by channel name.
  const listeners: Record<
    string,
    Array<(...args: unknown[]) => void>
  > = Object.create(null);

  // Mirror reference — set after creation so the send callback can route.
  let mirrorRef: MainDataMirror | null = null;

  const ipc: RendererIpcBridge = {
    invoke: vi.fn().mockResolvedValue(undefined),
    send: vi.fn((channel: string, ...args: unknown[]) => {
      if (channel === ipcEvent.PLUGIN_MESSAGE_TO_MAIN && mirrorRef) {
        const envelope = args[0] as PluginChannelEnvelope;
        if (!envelope || typeof envelope.pluginId !== "string") return;
        const msg = envelope.message;
        if (!msg) return;
        const callerId = envelope.pluginId;

        // Route by kind into the mirror's real handlers.
        if (msg.kind === "rdata-sub-next") {
          const m = msg as { subId: string; value: unknown };
          mirrorRef.handleSubNext(callerId, m.subId, m.value);
        } else if (msg.kind === "rdata-sub-end") {
          const m = msg as { subId: string; reason: string };
          mirrorRef.handleSubEnd(callerId, m.subId, m.reason);
        } else if (msg.kind === "rdata-get-reply") {
          const m = msg as {
            callId: string;
            value: unknown;
            exposed: boolean;
          };
          mirrorRef.handleGetReply(callerId, m.callId, m.value, m.exposed);
        }
      }
    }),
    // Returns an unsubscribe, matching the real preload bridge: rendererBridge
    // stores the return value of ipc.on and CALLS it on dispose
    // (rendererBridge.ts:91, :424, :500-501). A fake that returns undefined
    // makes bridge.dispose() throw during teardown.
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const arr = (listeners[channel] ??= []);
      arr.push(listener);
      return () => {
        const idx = arr.indexOf(listener);
        if (idx >= 0) arr.splice(idx, 1);
      };
    }),
    off: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const arr = listeners[channel];
      if (arr) {
        const idx = arr.indexOf(listener);
        if (idx >= 0) arr.splice(idx, 1);
      }
    }),
  };

  // Mirror → Renderer direction: deliver to the runtime's
  // PLUGIN_MESSAGE_TO_RENDERER listener.
  const mirrorSendChannelMessage: SendChannelMessage = (callerId, msg) => {
    const channelListeners =
      listeners[ipcEvent.PLUGIN_MESSAGE_TO_RENDERER] ?? [];
    const envelope: PluginChannelEnvelope = {
      pluginId: callerId,
      message: msg as PluginChannelMessage,
    };
    for (const listener of channelListeners) {
      // The runtime's listener signature is (_event, envelope); we pass
      // a dummy event object as the first arg.
      listener(envelope);
    }
  };

  const mirror = createMainDataMirror({
    sendChannelMessage: mirrorSendChannelMessage,
  });
  mirrorRef = mirror;

  return { ipc, mirror, mirrorSendChannelMessage };
}

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

const BOOKMARKS = "@demo/bookmarks";
const INSIGHTS = "@demo/insights";
const STARRED_KEY = "plugin:@demo/bookmarks/starred";

let wiring: LoopWiring;
let runtime: InstanceType<typeof RendererPluginRuntime>;
let store: ReturnType<typeof configureStore>;

beforeEach(async () => {
  __resetRendererEntryRegistryForTests();

  wiring = createLoopWiring();

  // Set up globalThis.window.electron so createRendererBridge can find it.
  const w = globalThis as unknown as {
    window: Record<string, unknown>;
  };
  w.window.electron = { ipcRenderer: wiring.ipc };

  runtime = new RendererPluginRuntime({ ipcRenderer: wiring.ipc });
  store = configureStore({
    reducer: (state = {}) => state,
    middleware: (gdm) => gdm().concat(runtime.middlewares),
  });
  runtime.bindStore(store);
  await runtime.start();
});

afterEach(async () => {
  wiring.mirror.dispose();
  await runtime.shutdown();
  __resetRendererEntryRegistryForTests();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Scenario 1: Full expose → subscribe → update → deactivate → onEnd cycle
// ---------------------------------------------------------------------------

describe("reverse data (renderer runtime ↔ main mirror, faked IPC): expose → subscribe → deactivate → onEnd", () => {
  it("main-side subscriber receives values and terminal signal across the runtime↔mirror loop", async () => {
    // Step 1: Activate @demo/bookmarks on the renderer side.
    // This builds the gate, store, and bridge so the plugin can expose data.
    store.dispatch({
      type: "plugins/activated",
      payload: {
        pluginId: BOOKMARKS,
        access: [],
        version: "1.0.0",
        source: "dev" as const,
        trust: "unsigned" as const,
        epoch: 1,
      },
    });

    // Expose "starred" with an initial value via the runtime's data registry.
    const dataRegistry = runtime.getDataRegistry();
    const handle = dataRegistry.expose(BOOKMARKS, "starred", ["file1.txt"]);

    // Step 2: Main plugin @demo/insights subscribes via the mirror.
    const valueCb = vi.fn();
    const endHandler = vi.fn();
    const sub = wiring.mirror.on(INSIGHTS, STARRED_KEY, valueCb);
    sub.onEnd(endHandler);

    // The mirror sends rdata-subscribe → runtime's PLUGIN_MESSAGE_TO_RENDERER
    // listener → handleReverseDataMessage → dataRegistry.on(BOOKMARKS, "starred", cb)
    // → replay-1 fires synchronously → rdata-sub-next → mirror.handleSubNext.
    //
    // Step 3: Assert the value flows.
    expect(valueCb).toHaveBeenCalledTimes(1);
    expect(valueCb).toHaveBeenCalledWith(["file1.txt"]);

    // mirror.get should see the exposed value.
    const cachedValue = await wiring.mirror.get(INSIGHTS, STARRED_KEY);
    expect(cachedValue).toEqual(["file1.txt"]);

    // Step 4: Update the value renderer-side; assert cb fires again.
    handle.set(["file1.txt", "file2.txt"]);

    // The registry flushes on a microtask.
    await vi.waitFor(() => {
      expect(valueCb).toHaveBeenCalledTimes(2);
    });
    expect(valueCb).toHaveBeenLastCalledWith(["file1.txt", "file2.txt"]);

    // Step 5: Deactivate @demo/bookmarks via the real Redux action.
    // This triggers the middleware's PLUGIN_DEACTIVATED handler which calls
    // dataRegistry.disposePlugin(BOOKMARKS) → removeKey → onEnd handlers →
    // endReverseSub → rdata-sub-end → mirror.handleSubEnd.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: BOOKMARKS },
    });

    // Step 6: Assert endHandler fired with a reason naming @demo/bookmarks.
    expect(endHandler).toHaveBeenCalledTimes(1);
    expect(endHandler).toHaveBeenCalledWith(expect.stringContaining(BOOKMARKS));

    // Step 7: Assert staleness is actually gone.
    // 7a: A NEW mirror.on() for the same key gets NO replay-1 stale value.
    const freshCb = vi.fn();
    const freshSub = wiring.mirror.on(INSIGHTS, STARRED_KEY, freshCb);
    // The mirror entry was cleaned up by handleSubEnd — no replay.
    expect(freshCb).not.toHaveBeenCalled();
    freshSub.dispose();

    // 7b: mirror.get() no longer short-circuits on the dead cached value.
    // It must send a new rdata-get to the renderer (which will report
    // not-exposed since the plugin deactivated).
    const getPromise = wiring.mirror.get(INSIGHTS, STARRED_KEY);
    // The rdata-get flows through the loop: mirror → renderer → registry.get
    // → not exposed → rdata-get-reply { exposed: false } → mirror resolves
    // undefined.
    const getResult = await getPromise;
    expect(getResult).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Scenario 2: Never-exposed key — main subscribes, plugin deactivates,
// onEnd still fires via sweepReverseSubsForPlugin residue path
// ---------------------------------------------------------------------------

describe("reverse data (renderer runtime ↔ main mirror, faked IPC): never-exposed key", () => {
  it("onEnd fires for a key the plugin never exposed (sweep residue path)", async () => {
    // Activate @demo/bookmarks but do NOT expose "starred".
    store.dispatch({
      type: "plugins/activated",
      payload: {
        pluginId: BOOKMARKS,
        access: [],
        version: "1.0.0",
        source: "dev" as const,
        trust: "unsigned" as const,
        epoch: 1,
      },
    });

    // Main subscribes to a key that was never exposed.
    const valueCb = vi.fn();
    const endHandler = vi.fn();
    const sub = wiring.mirror.on(INSIGHTS, STARRED_KEY, valueCb);
    sub.onEnd(endHandler);

    // No value should have been delivered (key not exposed).
    expect(valueCb).not.toHaveBeenCalled();

    // Deactivate @demo/bookmarks. The registry has no entry for "starred"
    // so disposePlugin won't fire an end signal for it. But
    // sweepReverseSubsForPlugin catches the residue: the reverse sub entry
    // targets BOOKMARKS, so endReverseSub fires rdata-sub-end.
    store.dispatch({
      type: "plugins/deactivated",
      payload: { pluginId: BOOKMARKS },
    });

    // endHandler must fire with a reason naming @demo/bookmarks.
    expect(endHandler).toHaveBeenCalledTimes(1);
    expect(endHandler).toHaveBeenCalledWith(expect.stringContaining(BOOKMARKS));

    // Value callback was never called — no stale value was delivered.
    expect(valueCb).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Scenario 3: rdata-unsubscribe does NOT produce an rdata-sub-end
// ---------------------------------------------------------------------------

describe("reverse data (renderer runtime ↔ main mirror, faked IPC): unsubscribe does not echo termination", () => {
  it("main-initiated unsubscribe does not produce rdata-sub-end", async () => {
    // Activate and expose.
    store.dispatch({
      type: "plugins/activated",
      payload: {
        pluginId: BOOKMARKS,
        access: [],
        version: "1.0.0",
        source: "dev" as const,
        trust: "unsigned" as const,
        epoch: 1,
      },
    });

    const dataRegistry = runtime.getDataRegistry();
    dataRegistry.expose(BOOKMARKS, "starred", ["initial"]);

    // Subscribe from main.
    const valueCb = vi.fn();
    const endHandler = vi.fn();
    const sub = wiring.mirror.on(INSIGHTS, STARRED_KEY, valueCb);
    sub.onEnd(endHandler);

    // Value should have arrived.
    expect(valueCb).toHaveBeenCalledTimes(1);
    expect(valueCb).toHaveBeenCalledWith(["initial"]);

    // Clear the send mock to track only new calls.
    (wiring.ipc.send as ReturnType<typeof vi.fn>).mockClear();

    // Main-initiated unsubscribe: dispose the subscription.
    // This sends rdata-unsubscribe to the renderer, which disposes the
    // registry subscription locally WITHOUT sending rdata-sub-end back.
    sub.dispose();

    // Verify no rdata-sub-end was sent back. The ipc.send mock captures
    // all calls from the renderer side. Filter for PLUGIN_MESSAGE_TO_MAIN
    // messages with kind "rdata-sub-end".
    const sendCalls = (wiring.ipc.send as ReturnType<typeof vi.fn>).mock.calls;
    const subEndMessages = sendCalls.filter(
      (call: unknown[]) =>
        call[0] === ipcEvent.PLUGIN_MESSAGE_TO_MAIN &&
        (call[1] as PluginChannelEnvelope)?.message?.kind === "rdata-sub-end"
    );
    expect(subEndMessages).toHaveLength(0);

    // endHandler must NOT have fired — main asked to unsubscribe, so
    // echoing a termination back would be wrong.
    expect(endHandler).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: redrive against a renderer that already serves the subscription
// ---------------------------------------------------------------------------
// MainPluginRuntime re-drives the mirror on every renderer-ready ack, so a
// redrive routinely reaches a renderer that still holds the subscription for
// that subId. The renderer keeps one registry subscription per subId, so each
// value change is delivered once regardless of how many redrives arrived.

describe("reverse data (renderer runtime ↔ main mirror, faked IPC): redrive is idempotent", () => {
  it("re-driving a subscription the renderer already serves does not double-deliver", async () => {
    store.dispatch({
      type: "plugins/activated",
      payload: {
        pluginId: BOOKMARKS,
        access: [],
        version: "1.0.0",
        source: "dev" as const,
        trust: "unsigned" as const,
        epoch: 1,
      },
    });

    const dataRegistry = runtime.getDataRegistry();
    const handle = dataRegistry.expose(BOOKMARKS, "starred", ["initial"]);

    const valueCb = vi.fn();
    wiring.mirror.on(INSIGHTS, STARRED_KEY, valueCb);
    expect(valueCb).toHaveBeenCalledTimes(1);

    // The renderer is alive and still subscribed; redrive re-sends the same
    // subId, which the renderer answers with a fresh replay-1.
    wiring.mirror.redrive();
    expect(valueCb).toHaveBeenCalledTimes(2);

    valueCb.mockClear();
    handle.set(["initial", "second"]);

    await vi.waitFor(() => {
      expect(valueCb).toHaveBeenCalledWith(["initial", "second"]);
    });
    // One delivery per change. Two means the pre-redrive registry
    // subscription is still attached under the same subId.
    expect(valueCb).toHaveBeenCalledTimes(1);
  });
});
