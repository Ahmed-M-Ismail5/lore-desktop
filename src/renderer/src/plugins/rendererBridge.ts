// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Renderer-side PluginBridge. Composes the shared createBridge factory
// with IPC-based transports — the bridge shape and guard semantics come
// from the same code path as the main-side bridge; only the verbs that
// actually cross the process boundary are local to this file.

import {
  promisifyCommandRun,
  type CommandCallOptions,
  type Disposable,
  type LogLevel,
  type PluginBridge,
  type PortMessage,
  type StreamCallbacks,
  type StreamHandle,
} from "@lore-vcs/desktop-plugins-sdk";
import { createIpcInvokeHelper } from "@lore-vcs/desktop-plugins-sdk/_internal/ipcInvokeHelper";
import { createBridge } from "@pluginBridge/createBridge";
import { ipcEvent } from "@shared/ipcEvents";
import { type AccessGate } from "@shared/plugins/accessGate";

import {
  findRendererCommand,
  runRendererCommand,
} from "./domains/runRendererCommand";
import { makeLoggingGate } from "./makeLoggingGate";
import {
  subscribePluginPort,
  type PluginPortSnapshot,
} from "./pluginPortRegistry";
import { getStoreLabelRegistry } from "./storeFacadeSingleton";

import type { AppStore } from "../state/store";
import type { CommandsTransport } from "@pluginBridge/commandsNamespace";
import type { DataTransport } from "@pluginBridge/dataNamespace";
import type {
  EventsTransport,
  PluginEventsExt,
} from "@pluginBridge/eventsNamespace";
import type { LogTransport } from "@pluginBridge/logNamespace";
import type { PluginChannelEnvelope } from "@shared/pluginChannel";

const COMMAND_CALL_TIMEOUT_MS = 30_000;

export interface RendererBridgeDeps {
  pluginId: string;
  access: readonly string[];
  store: AppStore;
}

// Payload on the plugin:event broadcast channel. Tagged with the owning
// subscriptionId so a plugin holding multiple subscriptions on the same
// eventType doesn't fan every broadcast to all of them (N^2 deliveries).
interface PluginEventBroadcast {
  pluginId: string;
  eventType: string;
  subscriptionId: string;
  payloads: unknown[];
}

export function createRendererBridge(deps: RendererBridgeDeps): PluginBridge {
  const { pluginId } = deps;
  const gate: AccessGate = makeLoggingGate(pluginId, deps.access);

  // subscriptionId -> { eventType, handler }, keyed by the opaque id from
  // the main-side subscribe handler.
  const subscriptions: Record<
    string,
    { eventType: string; handler: (payloads: unknown[]) => void }
  > = {};

  const ipc = window.electron.ipcRenderer;

  // One broadcast listener per bridge; removed on dispose(). Dispatches to
  // the local subscription identified by subscriptionId.
  const onBroadcast = (payload: PluginEventBroadcast): void => {
    if (payload.pluginId !== pluginId) return;
    const sub = subscriptions[payload.subscriptionId];
    if (!sub) return;
    try {
      sub.handler(payload.payloads);
    } catch {
      // Plugin author's problem; swallow so one bad handler doesn't break siblings.
    }
  };
  const removeBroadcastListener = ipc.on(
    ipcEvent.PLUGIN_EVENT_BROADCAST,
    onBroadcast as (...args: unknown[]) => void
  );

  // Shared IPC invoke helper: owns in-flight tracking, error enveloping,
  // and cancel-on-dispose for every namespace transport in this bridge.
  const helper = createIpcInvokeHelper({ ipc, pluginId });

  const logTransport: LogTransport = {
    emit(level: LogLevel, args: readonly unknown[]) {
      void helper.invoke(
        ipcEvent.PLUGIN_LOG,
        { pluginId, level, args },
        { fireAndForget: true, description: "log" }
      );
    },
  };

  // Unverifiable casts in the transports below: results, payloads and data
  // values reach them as unknown (in-process domains, IPC, the label
  // registry); the caller's type comes from the SDK contract it named.
  const commandsTransport: CommandsTransport = {
    // Renderer-side call routing: renderer-domain commands run in-process;
    // everything else goes over the channel to main.
    call<R>(key: string, args: unknown, opts?: CommandCallOptions): Promise<R> {
      return promisifyCommandRun(
        (cbs) => startRun(key, args, cbs),
        opts
      ) as Promise<R>;
    },
    stream<I>(
      key: string,
      args: unknown,
      cbs?: StreamCallbacks<I>
    ): StreamHandle {
      const safeCbs: StreamCallbacks<unknown> = {
        next: cbs?.next,
        error: cbs?.error,
        complete: cbs?.complete,
      };
      let resolve: () => void;
      let reject: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      // Prevent unhandled rejection noise for un-awaited erroring handles.
      promise.catch(() => {});
      const run = startRun(key, args, {
        next(value) {
          safeCbs.next?.(value);
        },
        error(err) {
          safeCbs.error?.(err);
          reject!(err);
        },
        complete() {
          safeCbs.complete?.();
          resolve!();
        },
      });
      let cancelled = false;
      return {
        then: promise.then.bind(promise),
        cancel() {
          if (cancelled) return;
          cancelled = true;
          run.cancel();
          resolve!();
        },
      };
    },
  };

  const eventsTransport: EventsTransport = {
    subscribe<P>(
      eventType: string,
      typedHandler: (payloads: P[]) => void
    ): Disposable {
      const handler = typedHandler as (payloads: unknown[]) => void;
      // Fail fast on ungranted events without an IPC round-trip.
      gate.check("events", eventType);

      // Subscribe over IPC; main returns an opaque subscription id we retain
      // for unsubscribe. Stage the handler in a closure until the invoke
      // resolves so the mapping stays correct.
      let disposedLocal = false;
      let subscriptionId: string | null = null;
      const subscribePromise = helper
        .invoke<string>(
          ipcEvent.PLUGIN_EVENT_SUBSCRIBE,
          { pluginId, eventType },
          { description: "events.subscribe" }
        )
        .then(
          (id: string) => {
            if (disposedLocal) {
              // Disposed before subscription resolved — unsubscribe immediately.
              void helper.invoke(
                ipcEvent.PLUGIN_EVENT_UNSUBSCRIBE,
                { pluginId, subscriptionId: id },
                { fireAndForget: true, description: "events.unsubscribe" }
              );
              return;
            }
            subscriptionId = id;
            subscriptions[id] = { eventType, handler };
          },
          (err: unknown) => {
            // Helper-wrapped error already carries the pluginId tag; surface
            // it so wire-level failures are never silent.
            console.warn(err instanceof Error ? err.message : String(err));
          }
        );

      return {
        dispose() {
          if (disposedLocal) return;
          disposedLocal = true;
          if (subscriptionId !== null) {
            delete subscriptions[subscriptionId];
            void helper.invoke(
              ipcEvent.PLUGIN_EVENT_UNSUBSCRIBE,
              { pluginId, subscriptionId },
              { fireAndForget: true, description: "events.unsubscribe" }
            );
          } else {
            // Subscription id hasn't arrived yet; the subscribePromise handler
            // above will take care of unsubscribing.
            void subscribePromise;
          }
        },
      };
    },
  };

  // Port-receive consumer. When the per-plugin transport port becomes live,
  // route inbound PortMessage envelopes into the subscriptions the IPC
  // broadcast path uses, so handler-side behavior is preserved across both.
  let pluginPortMessageDispose: Disposable | null = null;
  const onPortMessage = (raw: unknown): void => {
    const msg = raw as PortMessage | null | undefined;
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.channel !== "string" || !Array.isArray(msg.payloads)) {
      return;
    }
    if (msg.channel.startsWith("event:")) {
      const eventType = msg.channel.slice("event:".length);
      const payloadsCopy = msg.payloads;
      for (const sub of Object.values(subscriptions)) {
        if (sub.eventType !== eventType) continue;
        try {
          sub.handler(payloadsCopy);
        } catch {
          // Plugin handler errors must not break sibling deliveries.
        }
      }
    }
  };

  const unsubscribePluginPort = subscribePluginPort(
    pluginId,
    (snapshot: PluginPortSnapshot) => {
      if (
        snapshot.state === "live" &&
        snapshot.port &&
        !pluginPortMessageDispose
      ) {
        pluginPortMessageDispose = snapshot.port.onMessage(onPortMessage);
      }
    }
  );

  // Per-plugin data facade backed by the shared label registry (reads).
  // Subscriptions opened via on() are tracked so dispose() can tear them down.
  const dataSubscriptions: Disposable[] = [];

  const dataFacade: DataTransport = {
    get<V>(key: string, args?: unknown): Promise<V> {
      // Gate denial must be synchronous/immediate — never wait on readiness.
      // However, both gate.check and resolveSelector can throw synchronously,
      // so we wrap the entire body to surface any sync throw as a rejected Promise.
      // This ensures callers can use .catch() or await/try-catch uniformly.
      try {
        gate.check("data", key);
        return getStoreLabelRegistry().get(key, args) as Promise<V>;
      } catch (err) {
        return Promise.reject(err);
      }
    },
    // Synchronous throw is intentional: on() is a sync method returning Disposable, not a Promise.
    on(
      key: string,
      cbOrArgs: ((value: unknown) => void) | unknown,
      cbParam?: (value: unknown) => void
    ) {
      gate.check("data", key);
      const sub = getStoreLabelRegistry().on(key, cbOrArgs, cbParam);
      dataSubscriptions.push(sub);
      return sub;
    },
  };

  // Streaming command call tracking. Null-prototype avoids prototype
  // collisions on callId strings.
  const activeCalls: Record<
    string,
    {
      cbs: StreamCallbacks<unknown>;
      timer: ReturnType<typeof setTimeout>;
    }
  > = Object.create(null);
  let nextCallId = 0;
  const pluginEventHandlers: Record<
    string,
    Array<(payloads: unknown[]) => void>
  > = Object.create(null);

  function cleanupCall(callId: string): void {
    const entry = activeCalls[callId];
    if (!entry) return;
    clearTimeout(entry.timer);
    delete activeCalls[callId];
  }

  function resetInactivityTimer(callId: string): void {
    const entry = activeCalls[callId];
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      const e = activeCalls[callId];
      if (!e) return;
      delete activeCalls[callId];
      e.cbs.error?.(
        new Error(
          `[${pluginId}] command call "${callId}" timed out (inactivity)`
        )
      );
      sendChannelMessage({ kind: "call-cancel", callId });
    }, COMMAND_CALL_TIMEOUT_MS);
  }

  // Routes a callback-based command run to the renderer-domain executor
  // (in-process) or the main-process channel (IPC). Both call() and
  // stream() delegate here; the 30s inactivity timeout applies to
  // channel-forwarded runs.
  function startRun(
    key: string,
    args: unknown,
    cbs: {
      next(value: unknown): void;
      error(err: Error): void;
      complete(): void;
    }
  ): { cancel(): void } {
    if (findRendererCommand(key)) {
      // Renderer-domain commands run in-process — gate-check here since
      // they bypass the main-side channel that normally enforces grants.
      try {
        gate.check("call", key);
      } catch (err) {
        cbs.error(err as Error);
        return { cancel: () => {} };
      }
      return runRendererCommand(
        { store: deps.store, pluginId },
        key,
        args,
        cbs
      );
    }
    const callId = `cmd-${nextCallId++}`;
    const timer = setTimeout(() => {
      const entry = activeCalls[callId];
      if (!entry) return;
      delete activeCalls[callId];
      entry.cbs.error?.(
        new Error(`[${pluginId}] commands.call("${key}") timed out`)
      );
      sendChannelMessage({ kind: "call-cancel", callId });
    }, COMMAND_CALL_TIMEOUT_MS);
    activeCalls[callId] = { cbs, timer };
    sendChannelMessage({ kind: "call", callId, key, args });
    return {
      cancel() {
        const entry = activeCalls[callId];
        if (!entry) return;
        clearTimeout(entry.timer);
        delete activeCalls[callId];
        sendChannelMessage({ kind: "call-cancel", callId });
      },
    };
  }

  const onChannelMessage = (envelope: PluginChannelEnvelope): void => {
    if (!envelope || envelope.pluginId !== pluginId) return;
    const message = envelope.message;
    if (message.kind === "call-next") {
      const entry = activeCalls[message.callId];
      if (!entry) return;
      resetInactivityTimer(message.callId);
      entry.cbs.next?.(message.value);
      return;
    }
    if (message.kind === "call-error") {
      const entry = activeCalls[message.callId];
      if (!entry) return;
      cleanupCall(message.callId);
      entry.cbs.error?.(new Error(message.error));
      return;
    }
    if (message.kind === "call-complete") {
      const entry = activeCalls[message.callId];
      if (!entry) return;
      cleanupCall(message.callId);
      entry.cbs.complete?.();
      return;
    }
    if (message.kind === "event") {
      const handlers = pluginEventHandlers[message.key];
      if (!handlers) return;
      for (const handler of [...handlers]) {
        try {
          // Single-item array: plugin events keep the coalesced-array
          // delivery contract of host events.
          handler([message.payload]);
        } catch {
          // Plugin author's problem; swallow so siblings still run.
        }
      }
    }
  };
  const removeChannelListener = ipc.on(
    ipcEvent.PLUGIN_MESSAGE_TO_RENDERER,
    onChannelMessage as (...args: unknown[]) => void
  );

  const sendChannelMessage = (
    message: PluginChannelEnvelope["message"]
  ): void => {
    ipc.send(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, { pluginId, message });
  };

  const ownPrefix = `plugin:${pluginId}/`;

  const pluginEventsExt: PluginEventsExt = {
    on<P>(fullKey: string, typedCb: (payloads: P[]) => void) {
      const cb = typedCb as (payloads: unknown[]) => void;
      const isForeign =
        fullKey.startsWith("plugin:") && !fullKey.startsWith(ownPrefix);

      // Renderer-side fast-fail for foreign keys; main remains authoritative.
      if (isForeign) {
        gate.check("events", fullKey);
        // Tell main to register this renderer for fan-out
        sendChannelMessage({ kind: "event-subscribe", key: fullKey });
      }

      const handlers = (pluginEventHandlers[fullKey] ??= []);
      handlers.push(cb);
      return {
        dispose() {
          const idx = handlers.indexOf(cb);
          if (idx >= 0) handlers.splice(idx, 1);
          if (handlers.length === 0) {
            delete pluginEventHandlers[fullKey];
            // Unregister from main when last handler for this foreign key
            // is removed
            if (isForeign) {
              sendChannelMessage({ kind: "event-unsubscribe", key: fullKey });
            }
          }
        },
      };
    },
    // The caller passes the BARE key; the shared namespace auto-prefixes
    // `plugin:<self>/` — forward as-is (already fully prefixed).
    emit(key, payload) {
      sendChannelMessage({ kind: "event", key, payload });
    },
  };

  // Build the base bridge from the shared factory, then wrap dispose() to
  // also tear down the broadcast listeners, local subscription state, and
  // the main-side bridge handle.
  const base = createBridge({
    pluginId,
    log: logTransport,
    commands: commandsTransport,
    events: eventsTransport,
    // Renderer-resident facades; the factory hangs them off the bridge and
    // routes plugin-prefixed events.on keys to pluginEventsExt.
    dataForPlugin: dataFacade,
    pluginEventsExt,
  });

  let disposed = false;
  return {
    ...base,
    dispose() {
      if (disposed) return;
      disposed = true;
      void helper.invoke(
        ipcEvent.PLUGIN_BRIDGE_DISPOSE,
        { pluginId },
        { fireAndForget: true, description: "bridge.dispose" }
      );
      helper.dispose();
      base.dispose();
      removeBroadcastListener();
      removeChannelListener();
      // Error out active streaming calls so callers don't hang.
      for (const callId of Object.keys(activeCalls)) {
        const entry = activeCalls[callId];
        clearTimeout(entry.timer);
        entry.cbs.error?.(new Error(`[${pluginId}] bridge disposed`));
        delete activeCalls[callId];
      }
      // Unsubscribe foreign event keys from main before clearing handlers
      for (const key of Object.keys(pluginEventHandlers)) {
        if (key.startsWith("plugin:") && !key.startsWith(ownPrefix)) {
          sendChannelMessage({ kind: "event-unsubscribe", key });
        }
        delete pluginEventHandlers[key];
      }
      unsubscribePluginPort();
      if (pluginPortMessageDispose) {
        pluginPortMessageDispose.dispose();
        pluginPortMessageDispose = null;
      }
      for (const sub of dataSubscriptions) {
        sub.dispose();
      }
      dataSubscriptions.length = 0;
      for (const key of Object.keys(subscriptions)) {
        delete subscriptions[key];
      }
    },
  };
}
