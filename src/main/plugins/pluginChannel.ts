// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Main-side half of the per-plugin channel. Rides the two PLUGIN_MESSAGE_*
// IPC channels with a discriminated envelope (src/shared/pluginChannel.ts):
// - "call"/"call-next"/"call-error"/"call-complete"/"call-cancel": streaming
//   command invocations against the plugin's registered domains.
// - "event": fire-and-forget occurrence from events.emit. The main process
//   is the reflector: it delivers to backend subscribers and re-broadcasts to
//   every renderer so all of the plugin's own contexts hear it.
// - "event-subscribe"/"event-unsubscribe": renderer-origin foreign plugin
//   event subscriptions. Main authorizes via the subscriber's gate and
//   registers for registry-driven fan-out on emit.

import {
  acceptsInbound,
  type PluginPhase,
} from "@shared/plugins/pluginLifecycle";
import log from "electron-log";

import {
  findMainDomainCommand,
  runMainDomainCommand,
} from "./runMainDomainCommand";
import { ipcEvent } from "../../shared/ipcEvents";
import { isPluginKey, parsePluginKey } from "../../shared/plugins/accessGate";
import { resolveDataKey } from "../../shared/plugins/resolveDataKey";

import type { PluginEventsExt } from "./bridge/eventsNamespace";
import type { MainCommandHost } from "./domains/defineMainDomain";
import type { MainDataMirror } from "./mainDataMirror";
import type { PluginDataRegistry } from "./pluginDataRegistry";
import type {
  PluginChannelEnvelope,
  PluginChannelMessage,
} from "../../shared/pluginChannel";
import type { AccessGate } from "../../shared/plugins/accessGate";
import type {
  AnyPluginDomain,
  Disposable,
} from "@lore-vcs/desktop-plugins-sdk";

export interface PluginChannelHandle {
  events: PluginEventsExt;
  registerDomain(domain: AnyPluginDomain): Disposable;
  callOwnCommand(
    key: string,
    args: unknown,
    cbs: { next?(v: unknown): void; error?(e: Error): void; complete?(): void }
  ): { cancel(): void };
  // Cross-plugin call: routes through the foreign-command pipeline with
  // the handle's pluginId as caller. The caller's gate is bound at handle
  // creation so bridge.ts doesn't need to re-lookup.
  callForeignCommand(
    key: string,
    args: unknown,
    cbs: { next?(v: unknown): void; error?(e: Error): void; complete?(): void }
  ): { cancel(): void };
}

export interface PluginChannelMain {
  createChannelForPlugin(pluginId: string): PluginChannelHandle;
  // In-flight arm: abort caller's active calls, notify-then-abort in-flight
  // foreign executions, reject in-flight data-gets targeting this plugin,
  // drop in-flight data-gets issued by it. Must run BEFORE deactivate() so
  // consumers receive clean terminal frames while the registry is still alive.
  notifyInflight(pluginId: string): void;
  // Subscriber arm: emit data-sub-end to every subscriber of keys owned by
  // this plugin. Must run AFTER deactivate() so a final data write from
  // inside deactivate() still reaches subscribers, but BEFORE
  // dataRegistry.disposePlugin so the registry listeners are still alive
  // when the signal fires.
  notifySubscribersEnd(pluginId: string): void;
  // Dispose phase: tear down dataRegistry entries, clear domains, event
  // handlers, and foreign subscriptions. Must run AFTER deactivate() so
  // the plugin's own outbound calls during deactivate() still resolve.
  disposePlugin(pluginId: string): void;
  shutdown(): void;
}

// Scan a plugin's domains for a command impl by key (skip $-prefixed metadata).
function findPluginCommand(
  domains: AnyPluginDomain[],
  key: string
): ((args: unknown, ctx: { signal: AbortSignal }) => unknown) | null {
  for (const domain of domains) {
    const cmds = domain.commands;
    if (!cmds) continue;
    for (const k of Object.keys(cmds)) {
      if (k.startsWith("$")) continue;
      if (k === key) {
        return cmds[k] as (
          args: unknown,
          ctx: { signal: AbortSignal }
        ) => unknown;
      }
    }
  }
  return null;
}

// Reverse-direction data replies: the renderer's answer to an rdata-* request
// that MAIN initiated on this plugin's behalf. They are inbound by direction
// only — each one settles an outbound call the plugin itself made, so they are
// exempt from the deactivating-phase drop at the onInbound entry guard.
//
// Outbound calls succeed for the whole of deactivate(). A
// main-side plugin awaiting ctx.data.get() of a renderer-owned key inside its
// own deactivate() sends rdata-get and then blocks on the reply; dropping that
// reply stalls it for MainDataMirror's DATA_GET_TIMEOUT_MS (10 s), which is
// more than triple DEACTIVATE_TIMEOUT_MS (3 s) — so the teardown missed its
// budget every time. Admitting the reply is what makes outbound calls work for the whole of deactivate().
//
// Safety: this does not widen the trust surface. Each handler
// (MainDataMirror.handleSubNext / handleSubEnd / handleGetReply) independently
// validates that the subId/callId belongs to the claimed caller, and that check
// is phase-independent. The residual spoof risk is the pre-existing
// plugin-id class (ref 22808), which applies to every verb in every phase.
const REVERSE_DATA_REPLY_KINDS: Record<string, true> = {
  "rdata-sub-next": true,
  "rdata-sub-end": true,
  "rdata-get-reply": true,
};

// Shared executor: runs a plugin command impl and delivers frames via
// callbacks. Handles Promise and AsyncIterable return types. Suppresses
// frames after abort.
function runPluginCommand(
  impl: (
    args: unknown,
    ctx: { signal: AbortSignal; caller?: string }
  ) => unknown,
  args: unknown,
  emitFrame: {
    next(value: unknown): void;
    error(message: string): void;
    complete(): void;
  },
  callerId?: string
): AbortController {
  const ac = new AbortController();
  let finished = false;

  function guard(): boolean {
    return finished || ac.signal.aborted;
  }

  void (async () => {
    try {
      const result = impl(args, { signal: ac.signal, caller: callerId });
      if (
        result != null &&
        typeof result === "object" &&
        Symbol.asyncIterator in (result as object)
      ) {
        const iter = result as AsyncIterable<unknown>;
        for await (const item of iter) {
          if (guard()) return;
          emitFrame.next(item);
        }
        if (guard()) return;
        emitFrame.complete();
      } else {
        const resolved = await result;
        if (guard()) return;
        emitFrame.next(resolved);
        emitFrame.complete();
      }
    } catch (e) {
      if (guard()) return;
      emitFrame.error(e instanceof Error ? e.message : String(e));
    } finally {
      finished = true;
    }
  })();

  return ac;
}

export function attachPluginChannel(params: {
  ipcMain: Electron.IpcMain;
  // Fan-out to every renderer; the per-bridge listener filters by pluginId.
  broadcast: (channel: string, payload: unknown) => void;
  // Authorization-only gate lookup. Null when no gate has been minted for
  // this plugin. Does NOT imply liveness — use getPhase() for that.
  getGate: (pluginId: string) => AccessGate | null;
  // Lifecycle phase oracle. The single source of truth for whether a plugin
  // accepts inbound traffic. Undefined for unknown/uninstalled plugins.
  getPhase: (pluginId: string) => PluginPhase | undefined;
  // Cross-plugin call support: wake a dormant target on demand. callerId is
  // passed only for calls made by a main-side backend, so the runtime can
  // refuse (reject) a wake that would close an activation cycle.
  wakePlugin: (pluginId: string, callerId?: string) => Promise<boolean>;
  // Lightweight probe for cross-plugin pre-checks.
  getTargetInfo: (pluginId: string) => {
    exists: boolean;
    errored: boolean;
    hasBackend: boolean;
  };
  // Plugin-owned data registry for data-get / data-subscribe verbs.
  dataRegistry?: PluginDataRegistry;
  // Mirror for renderer-owned data keys. Receives rdata-sub-next /
  // rdata-sub-end / rdata-get-reply from the renderer.
  dataMirror?: MainDataMirror;
}): PluginChannelMain {
  const {
    ipcMain,
    broadcast,
    getGate,
    getPhase,
    wakePlugin,
    getTargetInfo,
    dataMirror,
    dataRegistry,
  } = params;
  const domainsByPlugin: Record<string, AnyPluginDomain[]> =
    Object.create(null);
  const eventHandlersByPlugin: Record<
    string,
    Record<string, Array<(payloads: unknown[]) => void>>
  > = Object.create(null);
  // Per-plugin active streaming calls; keyed by callId. AbortController for
  // plugin-domain calls, a cancel shim for main-domain calls.
  const activeCallsByPlugin: Record<
    string,
    Record<string, { abort(): void }>
  > = Object.create(null);

  // Foreign plugin-event subscription registries. Registry-driven fan-out:
  // only explicitly subscribed + gate-authorized plugins receive foreign
  // events — no broadcast widening.
  //
  // Backend tier: subscriberPluginId → Set<fullEventKey>. The actual
  // handlers live in eventHandlersByPlugin[subscriberId][key] alongside
  // own-key handlers.
  const foreignBackendSubs: Record<string, Set<string>> = Object.create(null);
  // Renderer tier: subscriberPluginId → Set<fullEventKey>. Tracked so
  // emit fan-out can sendToRenderer(subscriberId, ...) for each key.
  const foreignRendererSubs: Record<string, Set<string>> = Object.create(null);

  // Reverse index: fullEventKey → Set<subscriberPluginId> (union of both
  // tiers). Avoids scanning every plugin on every emit.
  const foreignSubsByKey: Record<string, Set<string>> = Object.create(null);

  // Target-keyed reverse index of in-flight foreign command executions.
  // activeCallsByPlugin is keyed by CALLER, so when a target plugin is
  // deactivated we need a way to find and abort commands currently running
  // in that target's domains on behalf of foreign callers.
  const foreignExecutionsByTarget: Record<
    string,
    Set<{ abort(): void; notifyCallerError(msg: string): void }>
  > = Object.create(null);

  // --- Foreign plugin-data subscription registries -------------------------
  // Mirrors the event subscription registries above. Renderer-tier data
  // subscriptions are tracked by subId so unsubscribe can dispose the
  // registry listener. Backend-tier data subscriptions use the same
  // pluginDataRegistry.on() API and store the Disposable for cleanup.

  // Renderer tier: subscriberId → subId → { key, dispose }. Namespaced
  // per plugin so cross-plugin subId collisions are structurally impossible.
  // Both levels use Object.create(null) because plugin ids and
  // subIds are user-controlled strings.
  const rendererDataSubs: Record<
    string,
    Record<string, { key: string; dispose(): void }>
  > = Object.create(null);

  // --- In-flight data-get tracking -----------------------------------------
  // Mirrors foreignExecutionsByTarget for cross-plugin commands. Tracks
  // pending data-get calls so they can be rejected when the target plugin
  // deactivates or dropped when the issuer deactivates mid-flight.

  // Target-keyed reverse index: targetPluginId → Set<entry>. Each entry
  // can notify the caller of an error (target deactivated) or be silently
  // dropped (issuer deactivated).
  const inflightDataGetsByTarget: Record<
    string,
    Set<{ subscriberId: string; callId: string; reject(reason: string): void }>
  > = Object.create(null);

  // Issuer-keyed index: subscriberPluginId → Set<entry>. Used to drop
  // pending data-gets when the issuer deactivates without delivering to a
  // dead port.
  const inflightDataGetsByIssuer: Record<
    string,
    Set<{ targetId: string; callId: string; drop(): void }>
  > = Object.create(null);

  // --- Data subscription reverse index by target ---------------------------
  // targetPluginId → Set<{ subscriberId, subId }>. Tracks which renderer-
  // tier data subscriptions target a given plugin's keys, so we can emit
  // data-sub-end when that plugin deactivates. Uses (subscriberId, subId)
  // tuples because subIds are only unique per subscriber.
  const rendererDataSubsByTarget: Record<
    string,
    Set<{ subscriberId: string; subId: string }>
  > = Object.create(null);

  function addForeignSub(
    registry: Record<string, Set<string>>,
    subscriberId: string,
    key: string
  ): void {
    const subs = (registry[subscriberId] ??= new Set());
    subs.add(key);
    const byKey = (foreignSubsByKey[key] ??= new Set());
    byKey.add(subscriberId);
  }

  function removeForeignSub(
    registry: Record<string, Set<string>>,
    subscriberId: string,
    key: string
  ): void {
    const subs = registry[subscriberId];
    if (subs) {
      subs.delete(key);
      if (subs.size === 0) delete registry[subscriberId];
    }
    const byKey = foreignSubsByKey[key];
    if (byKey) {
      // Only remove from reverse index if the subscriber has no registrations
      // in EITHER tier for this key.
      const stillInBackend = foreignBackendSubs[subscriberId]?.has(key);
      const stillInRenderer = foreignRendererSubs[subscriberId]?.has(key);
      if (!stillInBackend && !stillInRenderer) {
        byKey.delete(subscriberId);
        if (byKey.size === 0) delete foreignSubsByKey[key];
      }
    }
  }

  // Purge all foreign subscriptions for a plugin (both tiers). Called on
  // disposePlugin / deactivation.
  function purgeAllForeignSubs(subscriberId: string): void {
    for (const registry of [foreignBackendSubs, foreignRendererSubs]) {
      const keys = registry[subscriberId];
      if (!keys) continue;
      for (const key of keys) {
        const byKey = foreignSubsByKey[key];
        if (byKey) {
          byKey.delete(subscriberId);
          if (byKey.size === 0) delete foreignSubsByKey[key];
        }
      }
      delete registry[subscriberId];
    }
  }

  function deliverEventToBackend(
    pluginId: string,
    key: string,
    payload: unknown
  ): void {
    const handlers = eventHandlersByPlugin[pluginId]?.[key];
    if (!handlers) return;
    for (const handler of [...handlers]) {
      try {
        // Single-item array: the events surface always delivers arrays.
        handler([payload]);
      } catch (err) {
        log.error(`[plugins/channel] ${pluginId} events handler threw`, err);
      }
    }
  }

  function sendToRenderer(pluginId: string, message: PluginChannelMessage) {
    const envelope: PluginChannelEnvelope = { pluginId, message };
    broadcast(ipcEvent.PLUGIN_MESSAGE_TO_RENDERER, envelope);
  }

  // Full emit fan-out: delivers to the owner's backend handlers + renderers,
  // PLUS any registered foreign subscribers (registry-driven, no broadcast
  // widening). An unregistered/ungranted plugin receives nothing.
  function fanOutEvent(ownerId: string, key: string, payload: unknown): void {
    // 1. Owner's backend handlers
    deliverEventToBackend(ownerId, key, payload);
    // 2. Owner's renderers
    sendToRenderer(ownerId, { kind: "event", key, payload });
    // 3. Foreign subscribers (registry-driven)
    const subscribers = foreignSubsByKey[key];
    if (!subscribers) return;
    for (const subscriberId of subscribers) {
      // Skip the owner — already delivered above
      if (subscriberId === ownerId) continue;
      // Backend handlers for this subscriber
      deliverEventToBackend(subscriberId, key, payload);
      // Renderer for this subscriber (only if they have a renderer-tier sub)
      if (foreignRendererSubs[subscriberId]?.has(key)) {
        sendToRenderer(subscriberId, { kind: "event", key, payload });
      }
    }
  }

  function executeCall(
    pluginId: string,
    callId: string,
    key: string,
    args: unknown
  ): void {
    const domains = domainsByPlugin[pluginId];
    if (!domains) {
      sendToRenderer(pluginId, {
        kind: "call-error",
        callId,
        error: `[${pluginId}] no domains registered`,
      });
      return;
    }
    const impl = findPluginCommand(domains, key);
    if (!impl) {
      sendToRenderer(pluginId, {
        kind: "call-error",
        callId,
        error: `[${pluginId}] unknown command "${key}" — the plugin backend has not registered it`,
      });
      return;
    }

    const calls = (activeCallsByPlugin[pluginId] ??= Object.create(null));
    const ac = runPluginCommand(
      impl,
      args,
      {
        next(value) {
          sendToRenderer(pluginId, { kind: "call-next", callId, value });
        },
        error(message) {
          sendToRenderer(pluginId, {
            kind: "call-error",
            callId,
            error: message,
          });
          delete calls[callId];
        },
        complete() {
          sendToRenderer(pluginId, { kind: "call-complete", callId });
          delete calls[callId];
        },
      },
      pluginId
    );
    calls[callId] = ac;
  }

  // Bare (unprefixed) keys from a renderer page can only be main-domain
  // commands: renderer-domain keys are routed in-process on the renderer side
  // and never reach this channel.
  function executeMainDomainCall(
    pluginId: string,
    callId: string,
    key: string,
    args: unknown
  ): void {
    const mainCmd = findMainDomainCommand(key);
    if (!mainCmd) {
      sendToRenderer(pluginId, {
        kind: "call-error",
        callId,
        error: `[${pluginId}] unknown command "${key}"`,
      });
      return;
    }
    const gate = getGate(pluginId);
    if (!gate) {
      sendToRenderer(pluginId, {
        kind: "call-error",
        callId,
        error: `[${pluginId}] no access gate — authorization failed`,
      });
      return;
    }
    try {
      gate.check("call", key);
    } catch (err) {
      sendToRenderer(pluginId, {
        kind: "call-error",
        callId,
        error: (err as Error).message,
      });
      return;
    }
    // TODO: thread real main services (ref 22987)
    const host: MainCommandHost = {};
    const calls = (activeCallsByPlugin[pluginId] ??= Object.create(null));
    const run = runMainDomainCommand(mainCmd, host, args, {
      next(value) {
        sendToRenderer(pluginId, { kind: "call-next", callId, value });
      },
      error(err) {
        sendToRenderer(pluginId, {
          kind: "call-error",
          callId,
          error: err.message,
        });
        delete calls[callId];
      },
      complete() {
        sendToRenderer(pluginId, { kind: "call-complete", callId });
        delete calls[callId];
      },
    });
    calls[callId] = { abort: () => run.cancel() };
  }

  // Extracts the target plugin id from a `plugin:<id>/<command>` key.
  // Delegates to the shared parsePluginKey which handles scoped npm ids.
  function parseTargetId(fullKey: string): string | null {
    const parsed = parsePluginKey(fullKey);
    return parsed ? parsed.id : null;
  }

  // Shared async pipeline for cross-plugin command calls. Implements the
  // locked check order: gate → existence → errored → no-backend → wake →
  // command lookup → run. Each step short-circuits with a call-error frame
  // to the CALLER. Frames never flow to the target's renderer.
  function callForeignCommand(
    callerId: string,
    callerGate: AccessGate,
    targetId: string,
    fullKey: string,
    args: unknown,
    frameSink: {
      next(value: unknown): void;
      error(message: string): void;
      complete(): void;
    },
    fromBackend = false
  ): { cancel(): void } {
    let cancelled = false;
    let innerAc: AbortController | null = null;

    // Tracks the target-index entry once the run starts. Hoisted so the
    // synchronous cancel() closure can deregister it even though the entry
    // is created inside the async block.
    let targetEntry: {
      abort(): void;
      notifyCallerError(msg: string): void;
    } | null = null;

    // 1. Gate check — caller must hold the grant
    try {
      callerGate.check("call", fullKey);
    } catch (err) {
      frameSink.error((err as Error).message);
      return { cancel: () => {} };
    }

    // 2–6 are async; fire without blocking the caller
    void (async () => {
      // 2. Existence
      const info = getTargetInfo(targetId);
      if (!info.exists) {
        if (!cancelled) {
          frameSink.error(`[${callerId}] unknown plugin "${targetId}"`);
        }
        return;
      }

      // 3. Errored
      if (info.errored) {
        if (!cancelled) {
          frameSink.error(
            `[${callerId}] plugin "${targetId}" is in an errored state`
          );
        }
        return;
      }

      // 4. No backend
      if (!info.hasBackend) {
        if (!cancelled) {
          frameSink.error(
            `[${callerId}] plugin "${targetId}" has no backend entry point`
          );
        }
        return;
      }

      // 5. Wake if dormant — cancel arriving mid-wake must NOT abort the
      // shared activation; we simply don't dispatch after the await.
      if (!domainsByPlugin[targetId]) {
        let woke: boolean;
        try {
          woke = await (fromBackend
            ? wakePlugin(targetId, callerId)
            : wakePlugin(targetId));
        } catch (err) {
          if (!cancelled) {
            frameSink.error(`[${callerId}] ${(err as Error).message}`);
          }
          return;
        }
        if (cancelled) return;
        if (!woke) {
          frameSink.error(
            `[${callerId}] activation failed for plugin "${targetId}"`
          );
          return;
        }
      }

      if (cancelled) return;

      // 6. Command lookup
      const targetDomains = domainsByPlugin[targetId];
      if (!targetDomains) {
        frameSink.error(
          `[${callerId}] plugin "${targetId}" has no registered domains`
        );
        return;
      }
      const impl = findPluginCommand(targetDomains, fullKey);
      if (!impl) {
        frameSink.error(
          `[${callerId}] unknown command "${fullKey}" — the plugin backend has not registered it`
        );
        return;
      }

      if (cancelled) return;

      // Wrap the caller's frameSink so we can track the execution in the
      // target-keyed index and deregister on every exit path. The sinkFinished
      // flag is the idempotency guard: if disposePlugin fires the error via
      // notifyCallerError, the run's own error/complete path is suppressed.
      let sinkFinished = false;

      function deregister(): void {
        if (!targetEntry) return;
        const execs = foreignExecutionsByTarget[targetId];
        if (execs) {
          execs.delete(targetEntry);
          if (execs.size === 0) delete foreignExecutionsByTarget[targetId];
        }
        targetEntry = null;
      }

      targetEntry = {
        abort() {
          innerAc?.abort();
        },
        notifyCallerError(msg: string) {
          if (sinkFinished) return;
          sinkFinished = true;
          deregister();
          frameSink.error(msg);
        },
      };

      const targetExecs = (foreignExecutionsByTarget[targetId] ??= new Set());
      targetExecs.add(targetEntry);

      // Run the command with caller identity
      innerAc = runPluginCommand(
        impl,
        args,
        {
          next(value) {
            if (sinkFinished) return;
            frameSink.next(value);
          },
          error(message) {
            if (sinkFinished) return;
            sinkFinished = true;
            deregister();
            frameSink.error(message);
          },
          complete() {
            if (sinkFinished) return;
            sinkFinished = true;
            deregister();
            frameSink.complete();
          },
        },
        callerId
      );
    })();

    return {
      cancel() {
        cancelled = true;
        // Deregister from target index on caller-side cancel (before abort,
        // since abort suppresses further frames via the run's guard).
        if (targetEntry) {
          const execs = foreignExecutionsByTarget[targetId];
          if (execs) {
            execs.delete(targetEntry);
            if (execs.size === 0) delete foreignExecutionsByTarget[targetId];
          }
          targetEntry = null;
        }
        innerAc?.abort();
      },
    };
  }

  // --- Data verb handlers --------------------------------------------------

  // One-shot read of a plugin-owned data key. Foreign keys are gate-checked;
  // dormant targets are woken. If the key is still not exposed
  // after activation, the reply carries exposed=false.
  //
  // In-flight tracking: the async wake path may be in progress
  // when the target or issuer deactivates. We register in both the target
  // and issuer indices so disposePlugin can reject (target gone) or drop
  // (issuer gone) the pending call.
  function handleDataGet(
    subscriberId: string,
    callId: string,
    fullKey: string
  ): void {
    if (!dataRegistry) {
      // No registry attached — reply as not-exposed so the caller's
      // promise resolves instead of hanging.
      sendToRenderer(subscriberId, {
        kind: "data-next",
        callId,
        value: undefined,
        exposed: false,
      });
      return;
    }

    const r = resolveDataKey({
      callerId: subscriberId,
      key: fullKey,
      op: "get",
      // data-get only carries plugin keys. A non-plugin key is not
      // routable here, so classify it as "host" and reject below —
      // exactly what the old parsePluginKey null branch did.
      isHostKey: (k) => !isPluginKey(k),
      checkGrant(key) {
        const gate = getGate(subscriberId);
        if (!gate) return false;
        try {
          gate.check("data", key);
          return true;
        } catch {
          return false;
        }
      },
      isLocallyExposed: (owner, localKey) =>
        dataRegistry ? dataRegistry.get(owner, localKey).exposed : false,
    });

    // Non-plugin key or malformed plugin: key — not routable.
    if (r.kind === "host" || r.kind === "invalid") {
      sendToRenderer(subscriberId, {
        kind: "data-next",
        callId,
        value: undefined,
        exposed: false,
      });
      return;
    }

    // Gate/phase denial — indistinguishable from absence.
    if (!r.granted) {
      sendToRenderer(subscriberId, {
        kind: "data-next",
        callId,
        value: undefined,
        exposed: false,
      });
      return;
    }

    // r.kind is "own" or "foreign" here, so owner is normally present. It can
    // still be EMPTY: parsePluginKey("plugin:/x") returns a non-null parse with
    // id "" (there is a slash, so it is not malformed), and validateEntry
    // accepts a `data:plugin:/*` grant because it only checks that the prefix
    // parses, not that the id is non-empty. A bare `return` here would send no
    // frame at all and hang the caller's promise forever — the same unsettled-
    // data-get class of bug. Reply exposed:false so denial stays
    // indistinguishable from absence and the promise settles.
    if (!r.owner) {
      sendToRenderer(subscriberId, {
        kind: "data-next",
        callId,
        value: undefined,
        exposed: false,
      });
      return;
    }
    const targetId = r.owner;

    // Synchronous fast path: target already has domains registered (not
    // dormant). No async work → no in-flight tracking needed.
    if (domainsByPlugin[targetId]) {
      const info = getTargetInfo(targetId);
      if (!info.exists || info.errored || !info.hasBackend) {
        sendToRenderer(subscriberId, {
          kind: "data-next",
          callId,
          value: undefined,
          exposed: false,
        });
        return;
      }
      const result = dataRegistry.get(targetId, r.localKey);
      sendToRenderer(subscriberId, {
        kind: "data-next",
        callId,
        value: result.value,
        exposed: result.exposed,
      });
      return;
    }

    // Async path: target may need waking. Track the in-flight call so
    // deactivation of either side can intervene.
    let settled = false;

    // Idempotent deregistration from both indices.
    function deregister(): void {
      if (targetEntry) {
        const tSet = inflightDataGetsByTarget[targetId];
        if (tSet) {
          tSet.delete(targetEntry);
          if (tSet.size === 0) delete inflightDataGetsByTarget[targetId];
        }
        targetEntry = null;
      }
      if (issuerEntry) {
        const iSet = inflightDataGetsByIssuer[subscriberId];
        if (iSet) {
          iSet.delete(issuerEntry);
          if (iSet.size === 0) delete inflightDataGetsByIssuer[subscriberId];
        }
        issuerEntry = null;
      }
    }

    let targetEntry: {
      subscriberId: string;
      callId: string;
      reject(reason: string): void;
    } | null = {
      subscriberId,
      callId,
      reject(reason: string) {
        if (settled) return;
        settled = true;
        deregister();
        // Error frame FIRST so a pending client promise rejects rather
        // than resolving undefined. If data-next arrived first the client
        // would resolve on the "not exposed" frame and never observe the
        // rejection — violating the "in-flight get rejects" contract.
        sendToRenderer(subscriberId, {
          kind: "call-error",
          callId,
          error: reason,
        });
        // Follow-up data-next preserves the "target deactivated" vs
        // "key not exposed" discrimination for consumers that inspect
        // both frames.
        sendToRenderer(subscriberId, {
          kind: "data-next",
          callId,
          value: undefined,
          exposed: false,
        });
      },
    };

    let issuerEntry: {
      targetId: string;
      callId: string;
      drop(): void;
    } | null = {
      targetId,
      callId,
      drop() {
        if (settled) return;
        settled = true;
        deregister();
        // Silently dropped — the issuer is gone, no port to deliver to.
      },
    };

    const tSet = (inflightDataGetsByTarget[targetId] ??= new Set());
    tSet.add(targetEntry);
    const iSet = (inflightDataGetsByIssuer[subscriberId] ??= new Set());
    iSet.add(issuerEntry);

    // Wake-on-get: dormant targets are activated before reading.
    void (async () => {
      const info = getTargetInfo(targetId);
      if (!info.exists || info.errored || !info.hasBackend) {
        if (!settled) {
          settled = true;
          deregister();
          sendToRenderer(subscriberId, {
            kind: "data-next",
            callId,
            value: undefined,
            exposed: false,
          });
        }
        return;
      }

      // Wake if dormant — the target must activate and expose before we read.
      // wakePlugin rejects when the wake would close an activation cycle.
      // This await runs in a floating async block, so the rejection must be
      // caught here or it is an unhandled rejection in main that settles
      // nothing. A rejected wake is a failed wake: the caller gets the usual
      // refusal frame. The reason cannot ride that frame (denial is
      // indistinguishable from absence), hence the log — the foreign-call
      // sibling surfaces its message to the caller instead, so logs nothing.
      let woke: boolean;
      try {
        woke = await wakePlugin(targetId);
      } catch (err) {
        log.warn(
          `[plugins/channel] ${subscriberId} data-get wake of "${targetId}" refused: ${(err as Error).message}`
        );
        woke = false;
      }
      if (settled) return;
      if (!woke) {
        settled = true;
        deregister();
        sendToRenderer(subscriberId, {
          kind: "data-next",
          callId,
          value: undefined,
          exposed: false,
        });
        return;
      }

      settled = true;
      deregister();
      const result = dataRegistry.get(targetId, r.localKey);
      sendToRenderer(subscriberId, {
        kind: "data-next",
        callId,
        value: result.value,
        exposed: result.exposed,
      });
    })();
  }

  // Subscribe to a plugin-owned data key. Foreign keys are gate-checked.
  // Dormant targets are NOT woken — the subscription registers
  // and delivers nothing until the target activates and exposes.
  function handleDataSubscribe(
    subscriberId: string,
    subId: string,
    fullKey: string
  ): void {
    if (!dataRegistry) return;

    const r = resolveDataKey({
      callerId: subscriberId,
      key: fullKey,
      op: "on",
      isHostKey: (k) => !isPluginKey(k),
      checkGrant(key) {
        const gate = getGate(subscriberId);
        if (!gate) return false;
        try {
          gate.check("data", key);
          return true;
        } catch {
          return false;
        }
      },
      isLocallyExposed: (owner, localKey) =>
        dataRegistry ? dataRegistry.get(owner, localKey).exposed : false,
    });

    if (r.kind === "host" || r.kind === "invalid") return;
    if (!r.granted) return;
    // Unlike data-get, a bare return owes the sender nothing: `on()` resolves
    // locally and a subscription that never fires is indistinguishable from a
    // key its owner never exposes, so there is no promise left hanging.
    if (!r.owner) return;

    const disposable = dataRegistry.on(
      r.owner,
      r.localKey,
      (value: unknown) => {
        sendToRenderer(subscriberId, {
          kind: "data-sub-next",
          subId,
          value,
        });
      }
    );

    const targetId = r.owner;

    const pluginSubs = (rendererDataSubs[subscriberId] ??= Object.create(
      null
    ) as Record<string, { key: string; dispose(): void }>);
    pluginSubs[subId] = {
      key: fullKey,
      dispose: disposable.dispose,
    };
    // Track by target so we can emit data-sub-end when the target deactivates.
    const targetSet = (rendererDataSubsByTarget[targetId] ??= new Set());
    targetSet.add({ subscriberId, subId });
  }

  function handleDataUnsubscribe(subscriberId: string, subId: string): void {
    const pluginSubs = rendererDataSubs[subscriberId];
    if (!pluginSubs) return;
    const entry = pluginSubs[subId];
    if (!entry) return;
    entry.dispose();
    removeRendererDataSub(subscriberId, subId, entry);
  }

  // Shared cleanup for a single renderer-tier data subscription. Removes
  // from both indices (subscriberId/subId → entry, targetId → tuples).
  function removeRendererDataSub(
    subscriberId: string,
    subId: string,
    entry: { key: string }
  ): void {
    const pluginSubs = rendererDataSubs[subscriberId];
    if (pluginSubs) {
      delete pluginSubs[subId];
      if (Object.keys(pluginSubs).length === 0)
        delete rendererDataSubs[subscriberId];
    }
    // Clean up target index
    const parsed = parsePluginKey(entry.key);
    if (parsed) {
      const tSet = rendererDataSubsByTarget[parsed.id];
      if (tSet) {
        for (const tuple of tSet) {
          if (tuple.subscriberId === subscriberId && tuple.subId === subId) {
            tSet.delete(tuple);
            break;
          }
        }
        if (tSet.size === 0) delete rendererDataSubsByTarget[parsed.id];
      }
    }
  }

  // Purge all renderer-tier data subscriptions for a plugin (as subscriber).
  function purgeRendererDataSubs(subscriberId: string): void {
    const pluginSubs = rendererDataSubs[subscriberId];
    if (!pluginSubs) return;
    for (const subId of Object.keys(pluginSubs)) {
      const entry = pluginSubs[subId];
      entry.dispose();
      // Clean up target index for each sub
      const parsed = parsePluginKey(entry.key);
      if (parsed) {
        const tSet = rendererDataSubsByTarget[parsed.id];
        if (tSet) {
          for (const tuple of tSet) {
            if (tuple.subscriberId === subscriberId && tuple.subId === subId) {
              tSet.delete(tuple);
              break;
            }
          }
          if (tSet.size === 0) delete rendererDataSubsByTarget[parsed.id];
        }
      }
    }
    delete rendererDataSubs[subscriberId];
  }

  // Emit data-sub-end to every renderer-tier subscriber of keys owned by
  // the deactivating plugin, then tear down the subscription. Called BEFORE
  // dataRegistry.disposePlugin so the registry listeners are still alive
  // when the signal fires.
  function emitDataSubEndForTarget(targetId: string, reason: string): void {
    const tuples = rendererDataSubsByTarget[targetId];
    if (!tuples) return;
    // Snapshot: iteration mutates the set via removeRendererDataSub.
    for (const { subscriberId, subId } of [...tuples]) {
      const pluginSubs = rendererDataSubs[subscriberId];
      const entry = pluginSubs?.[subId];
      if (!entry) continue;
      sendToRenderer(subscriberId, {
        kind: "data-sub-end",
        subId,
        reason,
      });
      entry.dispose();
      removeRendererDataSub(subscriberId, subId, entry);
    }
  }

  // Reject all in-flight data-gets targeting the deactivating plugin.
  // ORDER MATTERS: must fire BEFORE abort/teardown, mirroring the
  // foreignExecutionsByTarget discipline (rev-1382). Once teardown fires,
  // the guard suppresses all further frames and the consumer would hang.
  function rejectInflightDataGetsForTarget(
    targetId: string,
    reason: string
  ): void {
    const entries = inflightDataGetsByTarget[targetId];
    if (!entries) return;
    // Snapshot: reject() mutates the set via deregister().
    for (const entry of [...entries]) {
      entry.reject(reason);
    }
    // Belt-and-suspenders: reject already deregisters each entry.
    delete inflightDataGetsByTarget[targetId];
  }

  // Drop all in-flight data-gets issued by the deactivating plugin.
  // The issuer is gone — delivering to a dead port is pointless.
  function dropInflightDataGetsForIssuer(issuerId: string): void {
    const entries = inflightDataGetsByIssuer[issuerId];
    if (!entries) return;
    for (const entry of [...entries]) {
      entry.drop();
    }
    delete inflightDataGetsByIssuer[issuerId];
  }

  const onInbound = (_event: Electron.IpcMainEvent, raw: unknown): void => {
    const envelope = raw as Partial<PluginChannelEnvelope> | null;
    if (!envelope || typeof envelope.pluginId !== "string") return;
    const message = envelope.message;
    if (!message || typeof message !== "object") return;
    const pluginId = envelope.pluginId;

    // Reject messages from plugins whose phase does not accept inbound
    // traffic. The phase oracle (pluginLifecycle.ts) is the single source
    // of truth: loaded, activating, and active accept; deactivating and
    // dead do not. This replaces the old gate-presence check — the gate
    // is now authorization-only.
    //
    // This proves the claimed id is in an accepting phase; it does NOT
    // prove the sender is that plugin. Native plugins share one renderer
    // and the preload exposes only a fixed channel allowlist (not per plugin), so
    // any of them can post here with another active plugin's id. That is
    // pre-existing and deliberately deferred (ref 22808). Closing it
    // requires per-plugin process isolation across every channel, not a
    // per-channel token.
    //
    // Retired __host__ sentinel: reverse-direction data replies
    // (rdata-sub-next, rdata-sub-end, rdata-get-reply) travel under the real
    // caller plugin id rather than a host sentinel. They are exempted from
    // the phase check below (see REVERSE_DATA_REPLY_KINDS) because they
    // complete a call the plugin itself made, but they are NOT ungated: the
    // mirror's ownership check
    // (MainDataMirror.handleSubNext/handleSubEnd/handleGetReply) validates
    // that the subId/callId belongs to the claimed caller, preventing
    // cross-plugin forgery. That check does not depend on phase, so the
    // exemption keeps the attack surface at the pre-existing plugin-id spoof
    // class (ref 22808) rather than reopening the ungated host-identity hole
    // that __host__ created.
    //
    // Guard-at-entry is this codebase's convention (rendererBridgeServer.ts
    // guards independently at its own entry point), so this is the ONLY phase
    // check on the inbound path. The four duplicates that used to sit behind
    // it — executeMainDomainCall, handleDataGet.checkGrant,
    // handleDataSubscribe.checkGrant and the event-subscribe case — were
    // unreachable by construction and were deleted.
    //
    // Being the only check makes this guard responsible for the terminal
    // frame each verb owes its sender, which the deleted inner guards used to
    // own. Two call-settling verbs are therefore special-cased below, on top
    // of the reverse-reply exemption above.
    const phase = getPhase(pluginId);
    if (!acceptsInbound(phase) && !REVERSE_DATA_REPLY_KINDS[message.kind]) {
      // data-get and call each owe their sender a settling frame. Without
      // one the sender's promise settles only on a timeout —
      // PerPluginDataStore's 10 s lost-reply timer for data-get,
      // rendererBridge's 30 s COMMAND_CALL_TIMEOUT_MS for call — stalling
      // the caller for the whole budget.
      //
      // Only for a KNOWN plugin. An undefined phase means no such plugin is
      // installed, so there is no store or bridge holding a pending call to
      // settle, and answering would emit a frame in response to an
      // unidentified sender. Silence stays correct there.
      if (
        phase !== undefined &&
        (message.kind === "data-get" || message.kind === "call") &&
        typeof message.callId === "string"
      ) {
        if (message.kind === "data-get") {
          // Denial is indistinguishable from absence.
          sendToRenderer(pluginId, {
            kind: "data-next",
            callId: message.callId,
            value: undefined,
            exposed: false,
          });
        } else {
          sendToRenderer(pluginId, {
            kind: "call-error",
            callId: message.callId,
            error: `[${pluginId}] is not accepting inbound messages (phase=${phase}) — call dropped`,
          });
        }
      }
      // debug, not warn: in-flight renderer traffic arriving during a plugin's
      // teardown is expected, and one line per late message floods the log at
      // every deactivation and at quit.
      log.debug(
        `[plugins/channel] ${pluginId} is not accepting inbound messages (phase=${phase ?? "unknown"}) — message dropped`
      );
      return;
    }

    switch (message.kind) {
      case "call":
        if (
          typeof message.callId === "string" &&
          typeof message.key === "string"
        ) {
          if (message.key.startsWith(`plugin:${pluginId}/`)) {
            // Own-backend command.
            executeCall(pluginId, message.callId, message.key, message.args);
          } else if (message.key.startsWith("plugin:")) {
            // Foreign plugin command — route through the cross-plugin pipeline.
            const targetId = parseTargetId(message.key);
            const callerGate = getGate(pluginId);
            if (!targetId || !callerGate) {
              sendToRenderer(pluginId, {
                kind: "call-error",
                callId: message.callId,
                error: `[${pluginId}] malformed cross-plugin key: "${message.key}"`,
              });
            } else {
              const callId = message.callId;
              const calls = (activeCallsByPlugin[pluginId] ??=
                Object.create(null));
              const handle = callForeignCommand(
                pluginId,
                callerGate,
                targetId,
                message.key,
                message.args,
                {
                  next(value) {
                    sendToRenderer(pluginId, {
                      kind: "call-next",
                      callId,
                      value,
                    });
                  },
                  error(msg) {
                    sendToRenderer(pluginId, {
                      kind: "call-error",
                      callId,
                      error: msg,
                    });
                    delete calls[callId];
                  },
                  complete() {
                    sendToRenderer(pluginId, {
                      kind: "call-complete",
                      callId,
                    });
                    delete calls[callId];
                  },
                }
              );
              calls[callId] = { abort: () => handle.cancel() };
            }
          } else {
            executeMainDomainCall(
              pluginId,
              message.callId,
              message.key,
              message.args
            );
          }
        }
        break;
      case "call-cancel":
        if (typeof message.callId === "string") {
          const calls = activeCallsByPlugin[pluginId];
          const ac = calls?.[message.callId];
          if (ac) {
            ac.abort();
            delete calls![message.callId];
          }
        }
        break;
      case "event":
        if (typeof message.key === "string") {
          // Defense in depth: with auto-prefixing this always holds for
          // well-behaved SDKs; malformed senders still get dropped.
          if (!message.key.startsWith(`plugin:${pluginId}/`)) {
            log.warn(
              `[plugins/channel] ${pluginId} event key "${message.key}" does not match plugin prefix — dropped`
            );
            break;
          }
          // Fan out to owner + registered foreign subscribers
          fanOutEvent(pluginId, message.key, message.payload);
        }
        break;
      case "event-subscribe":
        if (typeof message.key === "string") {
          // Renderer-origin foreign plugin-event subscription. Authoritative
          // main-side gate check — the renderer fast-fails but main is the
          // security boundary. The phase check lives at the onInbound entry
          // guard only: guard-at-entry is this codebase's convention,
          // and a duplicate here was unreachable by construction.
          const subGate = getGate(pluginId);
          if (!subGate) {
            log.warn(
              `[plugins/channel] ${pluginId} no access gate — event-subscribe for "${message.key}" dropped`
            );
            break;
          }
          try {
            subGate.check("events", message.key);
          } catch (err) {
            log.warn(
              `[plugins/channel] ${pluginId} event-subscribe denied: ${(err as Error).message}`
            );
            break;
          }
          addForeignSub(foreignRendererSubs, pluginId, message.key);
        }
        break;
      case "event-unsubscribe":
        if (typeof message.key === "string") {
          removeForeignSub(foreignRendererSubs, pluginId, message.key);
        }
        break;
      case "data-get":
        if (
          typeof message.callId === "string" &&
          typeof message.key === "string"
        ) {
          handleDataGet(pluginId, message.callId, message.key);
        }
        break;
      case "data-subscribe":
        if (
          typeof message.subId === "string" &&
          typeof message.key === "string"
        ) {
          handleDataSubscribe(pluginId, message.subId, message.key);
        }
        break;
      case "data-unsubscribe":
        if (typeof message.subId === "string") {
          handleDataUnsubscribe(pluginId, message.subId);
        }
        break;
      // Reverse-direction data replies from the renderer. These used to
      // bypass the inbound gate via the "__host__" sentinel. Now
      // they pass through the phase/liveness check above and are validated
      // by the mirror's ownership API.
      case "rdata-sub-next":
        if (
          dataMirror &&
          typeof (message as { subId?: string }).subId === "string"
        ) {
          dataMirror.handleSubNext(
            pluginId,
            (message as { subId: string }).subId,
            (message as { value: unknown }).value
          );
        }
        break;
      case "rdata-sub-end":
        if (
          dataMirror &&
          typeof (message as { subId?: string }).subId === "string"
        ) {
          dataMirror.handleSubEnd(
            pluginId,
            (message as { subId: string }).subId,
            (message as { reason?: string }).reason ?? "unknown"
          );
        }
        break;
      case "rdata-get-reply":
        if (
          dataMirror &&
          typeof (message as { callId?: string }).callId === "string"
        ) {
          dataMirror.handleGetReply(
            pluginId,
            (message as { callId: string }).callId,
            (message as { value: unknown }).value,
            (message as { exposed: boolean }).exposed
          );
        }
        break;
      default:
        break;
    }
  };
  ipcMain.on(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, onInbound);

  function createChannelForPlugin(pluginId: string): PluginChannelHandle {
    const ownPrefix = `plugin:${pluginId}/`;

    const eventsExt: PluginEventsExt = {
      on<P>(fullKey: string, typedCb: (payloads: P[]) => void) {
        // Unverifiable: emitted payloads cross the plugin boundary untyped;
        // P is whatever the subscriber's contract declares for fullKey.
        const cb = typedCb as (payloads: unknown[]) => void;
        const isForeign =
          fullKey.startsWith("plugin:") && !fullKey.startsWith(ownPrefix);

        // Foreign keys require a phase + gate check — no wake (events.on
        // never wakes anyone; the emitting plugin must already be active).
        if (isForeign) {
          if (!acceptsInbound(getPhase(pluginId))) {
            throw new Error(
              `[${pluginId}] is not accepting inbound messages (phase=${getPhase(pluginId) ?? "unknown"}) — cannot subscribe to "${fullKey}"`
            );
          }
          const gate = getGate(pluginId);
          if (!gate) {
            throw new Error(
              `[${pluginId}] no access gate — cannot subscribe to "${fullKey}"`
            );
          }
          // Throws GrantDenied on failure
          gate.check("events", fullKey);
        }

        const byKey = (eventHandlersByPlugin[pluginId] ??= Object.create(
          null
        ) as Record<string, Array<(payloads: unknown[]) => void>>);
        const handlers = (byKey[fullKey] ??= []);
        handlers.push(cb);

        // Track foreign subscription in the registry for emit fan-out
        if (isForeign) {
          addForeignSub(foreignBackendSubs, pluginId, fullKey);
        }

        return {
          dispose() {
            const idx = handlers.indexOf(cb);
            if (idx >= 0) handlers.splice(idx, 1);
            // Clean up foreign registry when last handler for this key is
            // removed from this subscriber
            if (isForeign && handlers.length === 0) {
              removeForeignSub(foreignBackendSubs, pluginId, fullKey);
            }
          },
        };
      },
      emit(key, payload) {
        // The caller passes the FULL auto-prefixed key. Fan out to owner
        // + all registered foreign subscribers.
        fanOutEvent(pluginId, key, payload);
      },
    };

    function registerDomain(domain: AnyPluginDomain): Disposable {
      const list = (domainsByPlugin[pluginId] ??= []);
      list.push(domain);
      return {
        dispose() {
          const idx = list.indexOf(domain);
          if (idx >= 0) list.splice(idx, 1);
        },
      };
    }

    function callOwnCommand(
      key: string,
      args: unknown,
      cbs: {
        next?(v: unknown): void;
        error?(e: Error): void;
        complete?(): void;
      }
    ): { cancel(): void } {
      const domains = domainsByPlugin[pluginId];
      const impl = domains ? findPluginCommand(domains, key) : null;
      if (!impl) {
        cbs.error?.(
          new Error(
            `[${pluginId}] unknown command "${key}" — the plugin backend has not registered it`
          )
        );
        return { cancel: () => {} };
      }

      const ac = runPluginCommand(
        impl,
        args,
        {
          next(value) {
            cbs.next?.(value);
          },
          error(message) {
            cbs.error?.(new Error(message));
          },
          complete() {
            cbs.complete?.();
          },
        },
        pluginId
      );

      return {
        cancel() {
          ac.abort();
        },
      };
    }

    function callForeignCommandFromHandle(
      key: string,
      args: unknown,
      cbs: {
        next?(v: unknown): void;
        error?(e: Error): void;
        complete?(): void;
      }
    ): { cancel(): void } {
      const targetId = parseTargetId(key);
      const callerGate = getGate(pluginId);
      if (!targetId || !callerGate) {
        cbs.error?.(
          new Error(`[${pluginId}] malformed cross-plugin key: "${key}"`)
        );
        return { cancel: () => {} };
      }

      const handle = callForeignCommand(
        pluginId,
        callerGate,
        targetId,
        key,
        args,
        {
          next(value) {
            cbs.next?.(value);
          },
          error(message) {
            cbs.error?.(new Error(message));
          },
          complete() {
            cbs.complete?.();
          },
        },
        true
      );

      return { cancel: () => handle.cancel() };
    }

    return {
      events: eventsExt,
      registerDomain,
      callOwnCommand,
      callForeignCommand: callForeignCommandFromHandle,
    };
  }

  return {
    createChannelForPlugin,
    // In-flight arm: abort active calls and in-flight foreign executions,
    // reject/drop in-flight data-gets. Runs BEFORE deactivate() so
    // consumers receive clean terminal frames while the registry is alive.
    notifyInflight(pluginId) {
      // Abort all active calls for this plugin (outgoing calls where this
      // plugin is the CALLER).
      const calls = activeCallsByPlugin[pluginId];
      if (calls) {
        for (const ac of Object.values(calls)) {
          ac.abort();
        }
        delete activeCallsByPlugin[pluginId];
      }

      // Abort in-flight foreign executions where this plugin is the TARGET.
      // ORDER MATTERS (rev-1382): deliver the terminal error frame BEFORE
      // aborting the controller, because runPluginCommand's guard()
      // suppresses all frames (including error/complete) once the
      // AbortController fires. Emitting first ensures the caller receives
      // a clean terminal frame through the run's existing error sink, which
      // triggers caller-side bookkeeping (activeCallsByPlugin cleanup,
      // renderer frame delivery).
      const targetExecs = foreignExecutionsByTarget[pluginId];
      if (targetExecs) {
        for (const entry of targetExecs) {
          entry.notifyCallerError(
            `[${pluginId}] plugin deactivated — in-flight command aborted`
          );
          entry.abort();
        }
        // notifyCallerError already deregisters each entry; belt-and-suspenders
        delete foreignExecutionsByTarget[pluginId];
      }

      // --- Data-plane cleanup ---
      // Reject in-flight data-gets targeting this plugin. Mirrors the
      // foreignExecutionsByTarget discipline above: notify consumers
      // BEFORE teardown so they receive a clean terminal frame.
      rejectInflightDataGetsForTarget(
        pluginId,
        `[${pluginId}] plugin deactivated — in-flight data.get aborted`
      );

      // Drop in-flight data-gets where this plugin is the ISSUER.
      // The port is dead — delivering to it is pointless.
      dropInflightDataGetsForIssuer(pluginId);

      // Tear down mirror subscriptions for this plugin. Inbound traffic
      // must stop reaching a plugin once teardown begins — leaving stale
      // mirror callbacks alive would invoke the dead plugin's closures
      // from handleSubNext after its gate is gone.
      dataMirror?.disposeForPlugin(pluginId);
    },
    // Subscriber arm: emit data-sub-end to every subscriber of keys owned
    // by this plugin. Must run AFTER deactivate() so a final data write
    // from inside deactivate() still reaches subscribers, but
    // BEFORE dataRegistry.disposePlugin so the registry listeners are
    // still alive when the signal fires.
    notifySubscribersEnd(pluginId) {
      emitDataSubEndForTarget(
        pluginId,
        `[${pluginId}] plugin deactivated — data source removed`
      );
    },
    // Dispose phase: tears down the plugin's own registrations. Runs AFTER
    // deactivate() so the plugin's outbound calls during deactivate() can
    // still resolve against its own domains and data handles.
    disposePlugin(pluginId) {
      // Dispose the plugin's exposed data handles. Sequenced
      // AFTER the notify phase's termination signals so subscribers have
      // already been notified before the handles are torn down.
      dataRegistry?.disposePlugin(pluginId);

      delete domainsByPlugin[pluginId];
      delete eventHandlersByPlugin[pluginId];
      // Clean up foreign subscription registrations (both tiers) so
      // emits no longer fan out to this deactivated plugin.
      purgeAllForeignSubs(pluginId);
      // Clean up renderer-tier data subscriptions for this plugin (as subscriber).
      purgeRendererDataSubs(pluginId);
    },
    shutdown() {
      ipcMain.off(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, onInbound);
      // Abort all active calls across all plugins.
      for (const pluginId of Object.keys(activeCallsByPlugin)) {
        const calls = activeCallsByPlugin[pluginId];
        if (calls) {
          for (const ac of Object.values(calls)) {
            ac.abort();
          }
        }
        delete activeCallsByPlugin[pluginId];
      }
      for (const pluginId of Object.keys(domainsByPlugin)) {
        delete domainsByPlugin[pluginId];
      }
      for (const pluginId of Object.keys(eventHandlersByPlugin)) {
        delete eventHandlersByPlugin[pluginId];
      }
      // Purge all foreign subscription registries
      for (const id of Object.keys(foreignBackendSubs)) {
        delete foreignBackendSubs[id];
      }
      for (const id of Object.keys(foreignRendererSubs)) {
        delete foreignRendererSubs[id];
      }
      for (const key of Object.keys(foreignSubsByKey)) {
        delete foreignSubsByKey[key];
      }
      // Clear target-keyed foreign execution index
      for (const id of Object.keys(foreignExecutionsByTarget)) {
        delete foreignExecutionsByTarget[id];
      }
      // Dispose all renderer-tier data subscriptions (nested per-plugin shape)
      for (const subscriberId of Object.keys(rendererDataSubs)) {
        const pluginSubs = rendererDataSubs[subscriberId];
        for (const subId of Object.keys(pluginSubs)) {
          pluginSubs[subId].dispose();
        }
        delete rendererDataSubs[subscriberId];
      }
      for (const id of Object.keys(rendererDataSubsByTarget)) {
        delete rendererDataSubsByTarget[id];
      }
      // Clear in-flight data-get indices
      for (const id of Object.keys(inflightDataGetsByTarget)) {
        delete inflightDataGetsByTarget[id];
      }
      for (const id of Object.keys(inflightDataGetsByIssuer)) {
        delete inflightDataGetsByIssuer[id];
      }
    },
  };
}
