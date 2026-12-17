// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Bridges a branded JsComponent into the React tree. Each mount gets its
// own factory call, its own instance, its own ctx, and its own DOM
// container — including one instance per row in a list.
//
// StrictMode handling: React 19 StrictMode double-invokes effects in dev
// (mount → unmount → mount). We track this with a `strictModePhase` ref
// that distinguishes the first cleanup (StrictMode teardown) from a real
// unmount. The first effect run sets phase to "first-mount". The
// synchronous cleanup sets it to "strict-cleanup". The second effect run
// sees "strict-cleanup" and knows it's the StrictMode remount — it
// proceeds normally without triggering the double-mount warning. A genuine
// double mount (no intervening unmount) would see phase still at
// "mounted", which triggers the dev warning.
//
// ctx.data: the data plane is wired from the per-plugin data store
// registry (getPluginDataStore) — the same source ContributionItem uses
// for React contributions. When the store is absent (dormant plugin),
// get() returns undefined and on() listens to the registry for
// store arrival, then subscribes to the real store. All subscriptions
// created through ctx.data are tracked in disposablesRef and auto-disposed
// on unmount, so the author never needs to hand-register them
// via onDispose.
//
// ctx.commands / ctx.events: wired from the per-plugin bridge registry.
// When the bridge is absent (dormant plugin), commands.call rejects with
// a descriptive error and commands.stream returns a handle that errors
// immediately. Every events.on and host-key data.on follows the bridge as it
// is published, withdrawn and republished (see subscribeWhenBridgePublished),
// whether made while dormant or live. events.emit is silently dropped when
// dormant. A JsComponent can mount before its plugin activates.

import {
  getPluginBridge,
  subscribeToBridgeRegistry,
} from "@renderer/plugins/pluginBridgeRegistry";
import { DATA_GET_TIMEOUT_MS } from "@renderer/plugins/pluginDataStoreAdapter";
import {
  getPluginDataStore,
  subscribeToRegistry,
} from "@renderer/plugins/pluginDataStoreRegistry";
import { isHostDataKey } from "@renderer/plugins/storeLabelRegistry";
import { ipcEvent } from "@shared/ipcEvents";
import { resolveDataKey } from "@shared/plugins/resolveDataKey";
import { memo, useCallback, useEffect, useRef } from "react";

import type {
  BrandedJsComponent,
  Disposable,
  JsComponentCommands,
  JsComponentContext,
  JsComponentData,
  JsComponentEvents,
  JsInstance,
  LogLevel,
  PluginBridge,
  PluginContract,
  PluginLog,
  StreamHandle,
} from "@lore-vcs/desktop-plugins-sdk";
import type { PerPluginDataStore } from "@renderer/plugins/pluginDataStoreAdapter";

type StrictModePhase = "idle" | "first-mount" | "strict-cleanup" | "mounted";

// No-op disposable shared across denial returns.
// eslint-disable-next-line @typescript-eslint/no-empty-function
const NOOP_DISPOSABLE: Disposable = Object.freeze({ dispose() {} });

// Keeps a bridge-backed subscription attached to whichever bridge the plugin
// has published, for the disposable's whole lifetime: nothing while dormant,
// one attach per newly published bridge (activation, and the unregister →
// republish of a plugin reload, which keeps contributions mounted), detached
// when the bridge is withdrawn. At most one inner subscription exists, and it
// is on the current bridge. Unbounded, like subscribeViaStore's store wait:
// the mount's disposal ends it, releasing the listener and the inner sub.
function subscribeWhenBridgePublished(
  pluginId: string,
  attach: (bridge: PluginBridge) => Disposable
): Disposable {
  // Set while the caller-driven initial sync runs, so its errors propagate.
  let initialSync = false;
  let disposed = false;
  let attachedTo: PluginBridge | null = null;
  let inner: Disposable | null = null;

  // Runs inside the registry's notify loop, so a throw must not escape.
  function safeDispose(d: Disposable | null): void {
    try {
      d?.dispose();
    } catch {
      // A withdrawn bridge may already be disposed; its subscription is dead
      // either way.
    }
  }

  function detach(): void {
    const prev = inner;
    inner = null;
    attachedTo = null;
    safeDispose(prev);
  }

  // Reads the registry rather than getBridge(): notify() fires synchronously
  // inside registerPluginBridge, before React re-renders, so getBridgeRef
  // still holds the stale value. Same reason the host-key get() wait and
  // subscribeViaStore read their registries directly.
  function sync(): void {
    if (disposed) return;
    const current = getPluginBridge(pluginId);
    if (current === attachedTo) return;
    detach();
    if (!current) return;
    // Claimed before attach so a notify fired from inside attach re-enters as
    // a no-op instead of attaching twice. A bridge whose attach throws stays
    // claimed, so it is not retried on every unrelated notify.
    attachedTo = current;
    let sub: Disposable;
    try {
      sub = attach(current);
    } catch (error) {
      // Registry-driven reattachment must not throw into the notify loop,
      // which would stop every other listener mid-fan-out. The caller's own
      // initial attach has no such loop, so it sees the error.
      if (initialSync) throw error;
      return;
    }
    // attach may itself withdraw or replace the bridge, or dispose us.
    if (disposed || attachedTo !== current) {
      safeDispose(sub);
      return;
    }
    inner = sub;
  }

  const unsub = subscribeToBridgeRegistry(sync);
  // A bridge published after render but before this mount effect has
  // already notified; pick it up now rather than waiting for the next one.
  initialSync = true;
  try {
    sync();
  } catch (error) {
    disposed = true;
    unsub();
    detach();
    throw error;
  } finally {
    initialSync = false;
  }

  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsub();
      detach();
    },
  };
}

// Creates the ctx.data surface for a JsComponent mount. All subscriptions
// are tracked in the provided disposables array so the host can auto-dispose
// them on unmount.
//
// All key resolution goes through the shared resolveDataKey so no
// consumer decides local-vs-remote on its own.
function createJsComponentData(
  pluginId: string,
  disposables: Array<{ dispose(): void }>,
  getBridge: () => PluginBridge | null,
  scope: { readonly disposed: boolean }
): JsComponentData<PluginContract> {
  function route(key: string, op: "get" | "on") {
    // The data registry is not directly available here — we probe via the
    // per-plugin store which wraps it. For the resolver's isLocallyExposed
    // we check the store's synchronous get().
    const store = getPluginDataStore(pluginId);
    return resolveDataKey({
      callerId: pluginId,
      key,
      op,
      isHostKey: isHostDataKey,
      checkGrant() {
        // Unconditionally true, and it must stay that way. The per-plugin
        // store is the real gate: get(), subscribe() and getAsync() each
        // call isReadAllowed (pluginDataStoreAdapter.ts:180/203/363), so
        // denial is enforced at read/subscribe time and stays
        // indistinguishable from absence.
        //
        // This used to return `!!store`, which answered a DORMANCY question
        // under a GRANT question's name. For a
        // foreign key that made resolveDataKey report granted:false while
        // dormant, so `on` returned NOOP_DISPOSABLE before ever reaching
        // subscribeViaStore — the only path that parks and re-attaches when
        // the store arrives. The subscription was permanently inert, not
        // merely late. Own keys were unaffected because resolveDataKey
        // short-circuits them with granted:true, which is why the sparkline
        // worked and this went unnoticed.
        //
        // Dormancy is already handled where it belongs: isLocallyExposed
        // below returns false without a store, so probeProcess yields
        // "unknown", and get()'s own `if (!store)` bail is unchanged.
        return true;
      },
      isLocallyExposed: (owner, localKey) => {
        if (!store) return false;
        return store.get(owner, localKey).exposed;
      },
    });
  }

  // Subscribe to a key via the per-plugin data store. Handles dormancy:
  // if the store is absent, delivers undefined and waits for the store to
  // arrive via the registry subscription.
  function subscribeViaStore(
    owner: string,
    localKey: string,
    cb: (value: unknown) => void
  ): { dispose(): void } {
    let disposed = false;
    let storeUnsub: (() => void) | null = null;
    let registryUnsub: (() => void) | null = null;

    function attachToStore(store: PerPluginDataStore): void {
      storeUnsub = store.subscribe(owner, localKey, () => {
        if (disposed) return;
        const result = store.get(owner, localKey);
        cb(result.value);
      });
      const current = store.get(owner, localKey);
      cb(current.value);
    }

    const currentStore = getPluginDataStore(pluginId);
    if (currentStore) {
      attachToStore(currentStore);
    } else {
      // Store absent (dormant plugin) — deliver undefined once.
      cb(undefined);
      registryUnsub = subscribeToRegistry(() => {
        if (disposed) return;
        const arrived = getPluginDataStore(pluginId);
        if (!arrived) return;
        if (registryUnsub) {
          registryUnsub();
          registryUnsub = null;
        }
        attachToStore(arrived);
      });
    }

    const disposable = {
      dispose(): void {
        if (disposed) return;
        disposed = true;
        if (registryUnsub) {
          registryUnsub();
          registryUnsub = null;
        }
        if (storeUnsub) {
          storeUnsub();
          storeUnsub = null;
        }
      },
    };

    disposables.push(disposable);
    return disposable;
  }

  return {
    get(key: string, args?: unknown): Promise<unknown> {
      const r = route(key, "get");

      // Host-key denial is an authoring error, not a legitimate absence
      // (this rule is stated only over foreign plugin keys).
      if (r.kind === "host") {
        const bridge = getBridge();
        if (bridge) {
          try {
            return bridge.data.get(key as never, args);
          } catch (err) {
            return Promise.reject(err);
          }
        }
        // Bridge absent (dormant plugin). Wait for it rather than
        // resolving undefined — the plugin may be waking (e.g. sparkline
        // get("stats") triggers activation, which creates the bridge).
        // Bounded by DATA_GET_TIMEOUT_MS to avoid hanging forever.
        return new Promise<unknown>((resolve) => {
          let settled = false;
          let unsub: (() => void) | null = null;
          let timer: ReturnType<typeof setTimeout> | null = null;

          function settle(value: unknown): void {
            if (settled) return;
            settled = true;
            if (unsub) {
              unsub();
              unsub = null;
            }
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            resolve(value);
          }

          // Disposal path: if the component unmounts before the bridge
          // arrives, cancel the wait so no dangling promise or
          // subscription leaks.
          disposables.push({
            dispose(): void {
              settle(undefined);
            },
          });

          // Must read the registry directly rather than getBridge()
          // (which reads getBridgeRef.current). notify() fires
          // synchronously inside registerPluginBridge, before React
          // re-renders, so the ref still holds the stale value. Same
          // reason subscribeViaStore reads getPluginDataStore(pluginId)
          // rather than a rendered value.
          unsub = subscribeToBridgeRegistry(() => {
            const arrived = getPluginBridge(pluginId);
            if (!arrived) return;
            // Bridge arrived — delegate to bridge.data.get. Host-key
            // denial deliberately rejects (authoring error), so we
            // propagate the rejection via resolve-of-promise.
            try {
              settle(arrived.data.get(key as never, args));
            } catch (err) {
              // Rejection for denied host key — surface it.
              settle(Promise.reject(err));
            }
          });

          timer = setTimeout(() => {
            timer = null;
            settle(undefined);
          }, DATA_GET_TIMEOUT_MS);
        });
      }
      if (r.kind === "invalid" || !r.granted) {
        return Promise.resolve(undefined);
      }

      // Plugin/own key — branch on process to avoid a needless round trip
      // for renderer-owned keys. getAsync is reserved for
      // "remote"/"unknown" where it wakes a dormant owner.
      const store = getPluginDataStore(pluginId);
      if (!store) return Promise.resolve(undefined);
      if (r.process === "local") {
        const result = store.get(r.owner!, r.localKey);
        return Promise.resolve(result.exposed ? result.value : undefined);
      }
      return store
        .getAsync(r.owner!, r.localKey)
        .then((result) => (result.exposed ? result.value : undefined));
    },

    on(
      key: string,
      cbOrArgs: ((value: unknown) => void) | unknown,
      cbParam?: (value: unknown) => void
    ): { dispose(): void } {
      // A stale ctx used after unmount must not leave a follower that
      // reattaches to every future bridge.
      if (scope.disposed) return NOOP_DISPOSABLE;
      const r = route(key, "on");

      // Disambiguate overloads: on(key, cb) vs on(key, args, cb).
      let args: unknown;
      let cb: (value: unknown) => void;
      if (typeof cbOrArgs === "function") {
        args = undefined;
        cb = cbOrArgs as (value: unknown) => void;
      } else {
        args = cbOrArgs;
        // typeof, not truthiness: a truthy non-function would otherwise be
        // assigned to `cb` and invoked inside the registry's `try { cb(v) }
        // catch {}` flush, where the TypeError is swallowed forever. The
        // silent drop below is deliberate — this guard only
        // decides whether we HAVE a callback, not what happens when we don't.
        if (typeof cbParam === "function") {
          cb = cbParam;
        } else {
          return NOOP_DISPOSABLE;
        }
      }

      if (r.kind === "host") {
        // Dormant — deliver undefined once; a live bridge delivers its own
        // initial value on attach.
        if (!getPluginBridge(pluginId)) cb(undefined);
        const deferred = subscribeWhenBridgePublished(pluginId, (arrived) =>
          args !== undefined
            ? arrived.data.on(key as never, args, cb as never)
            : arrived.data.on(key as never, cb as never)
        );
        if (scope.disposed) {
          deferred.dispose();
          return NOOP_DISPOSABLE;
        }
        disposables.push(deferred);
        return deferred;
      }

      if (r.kind === "invalid" || !r.granted) {
        // Inert subscription — agrees with get()'s denial.
        disposables.push(NOOP_DISPOSABLE);
        return NOOP_DISPOSABLE;
      }

      // Plugin/own key — delegate to the store's dual-parking subscribe.
      return subscribeViaStore(r.owner!, r.localKey, cb);
    },
  } as JsComponentData<PluginContract>;
}

// Creates the ctx.commands surface. Delegates to the bridge when available;
// degrades gracefully when the plugin is dormant.
function createJsComponentCommands(
  pluginId: string,
  getBridge: () => PluginBridge | null
): JsComponentCommands {
  return {
    call(key: string, args: unknown, opts?: unknown): Promise<unknown> {
      const bridge = getBridge();
      if (!bridge) {
        return Promise.reject(
          new Error(
            `[plugin:${pluginId}] commands.call("${key}") unavailable — plugin is dormant`
          )
        );
      }
      return bridge.commands.call(key as never, args as never, opts as never);
    },
    stream(key: string, args: unknown, cbs?: unknown): StreamHandle {
      const bridge = getBridge();
      if (!bridge) {
        const err = new Error(
          `[plugin:${pluginId}] commands.stream("${key}") unavailable — plugin is dormant`
        );
        const p = Promise.reject(err);
        // Prevent unhandled rejection noise.

        p.catch(() => {});
        const cbsObj = cbs as { error?: (e: Error) => void } | null | undefined;
        if (cbsObj && typeof cbsObj.error === "function") {
          cbsObj.error(err);
        }
        // eslint-disable-next-line @typescript-eslint/no-empty-function
        return { then: p.then.bind(p), cancel() {} };
      }
      return bridge.commands.stream(key as never, args as never, cbs as never);
    },
  } as JsComponentCommands;
}

// Creates the ctx.events surface. Delegates to the bridge when available;
// degrades gracefully when the plugin is dormant.
function createJsComponentEvents(
  pluginId: string,
  getBridge: () => PluginBridge | null,
  disposables: Array<{ dispose(): void }>,
  scope: { readonly disposed: boolean }
): JsComponentEvents {
  return {
    on(key: string, cb: (payloads: unknown[]) => void): Disposable {
      if (scope.disposed) return NOOP_DISPOSABLE;
      // Follows the bridge from the start: events have no replay, a
      // component can mount before its plugin activates, and a reload
      // replaces a live bridge.
      const deferred = subscribeWhenBridgePublished(pluginId, (arrived) =>
        arrived.events.on(key as never, cb as never)
      );
      disposables.push(deferred);
      return deferred;
    },
    emit(key: string, payload: unknown): void {
      const bridge = getBridge();
      if (!bridge) {
        // Dormant — silently drop. The plugin hasn't activated yet, so
        // there are no listeners to receive the event.
        return;
      }
      bridge.events.emit(key as never, payload as never);
    },
  } as JsComponentEvents;
}

// Routes JsComponent logs through the PLUGIN_LOG IPC channel so they land
// in emitPluginLog on main — identical sanitisation and [pluginId] prefix
// as every other plugin log surface. Same fire-and-forget pattern as
// rendererEntryLoader's createRegistrar.
function createPluginLog(pluginId: string): PluginLog {
  function forward(level: LogLevel, args: unknown[]): void {
    void window.electron.ipcRenderer
      .invoke(ipcEvent.PLUGIN_LOG, { pluginId, level, args })
      .catch(() => {
        // Swallow — a failed log must never escalate to caller code.
      });
  }

  return {
    info: (...args: unknown[]) => forward("info", args),
    warn: (...args: unknown[]) => forward("warn", args),
    error: (...args: unknown[]) => forward("error", args),
    debug: (...args: unknown[]) => forward("debug", args),
  };
}

export const HtmlMountAdapter = memo(function HtmlMountAdapter({
  branded,
  slotProps,
  pluginId,
  getBridge,
}: {
  readonly branded: BrandedJsComponent<Record<string, unknown>, PluginContract>;
  readonly slotProps: Record<string, unknown>;
  readonly pluginId: string;
  readonly getBridge: () => PluginBridge | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<JsInstance<Record<string, unknown>> | null>(null);
  const disposablesRef = useRef<Array<{ dispose(): void }>>([]);
  const phaseRef = useRef<StrictModePhase>("idle");

  // Track latest props for the update path without triggering re-mount.
  const propsRef = useRef(slotProps);
  propsRef.current = slotProps;

  // Read the bridge through a ref so the mount effect stops
  // depending on getBridge's identity. When a dormant plugin activates,
  // bridge transitions null→object, giving getBridge a new identity.
  // Without the ref, that identity change would tear down and recreate
  // every row's JsComponent instance.
  const getBridgeRef = useRef(getBridge);
  getBridgeRef.current = getBridge;

  // Registry first: a synchronous replay during registerPluginBridge runs
  // before React refreshes getBridgeRef. The prop is the fallback for
  // bridges that are not registered.
  const readBridge = useCallback(
    (): PluginBridge | null =>
      getPluginBridge(pluginId) ?? getBridgeRef.current(),
    [pluginId]
  );

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const phase = phaseRef.current;

    // Dev-only: detect a genuine double mount. A real double
    // mount means phase is "mounted" — the previous effect never cleaned
    // up. StrictMode's second invocation sees "strict-cleanup" instead.
    if (import.meta.env.DEV && phase === "mounted") {
      console.warn(
        "[HtmlMountAdapter] double mount detected without intervening unmount. " +
          "This leaks the previous JsComponent instance."
      );
    }

    const mountDisposables = disposablesRef.current;
    // Per-mount scope flag: once the cleanup runs, any late onDispose call
    // disposes the argument immediately rather than storing it in an array
    // that will never be drained again.
    const scope = { disposed: false };
    const log = createPluginLog(pluginId);
    const data = createJsComponentData(
      pluginId,
      mountDisposables,
      readBridge,
      scope
    );
    const commands = createJsComponentCommands(pluginId, readBridge);
    const events = createJsComponentEvents(
      pluginId,
      readBridge,
      mountDisposables,
      scope
    );

    const ctx: JsComponentContext<PluginContract> = {
      pluginId,
      log,
      data,
      commands,
      events,
      onDispose(disposable) {
        if (scope.disposed) {
          try {
            disposable.dispose();
          } catch {
            // Plugin's problem — must not propagate.
          }
          return;
        }
        mountDisposables.push(disposable);
      },
    };

    const factory = branded.__factory;
    let instance: ReturnType<typeof factory>;
    try {
      instance = factory(el, propsRef.current, ctx);
    } catch (error) {
      // React runs no cleanup for a failed effect; close the scope so
      // bridge followers don't reattach to future bridges.
      scope.disposed = true;
      for (const d of mountDisposables) {
        try {
          d.dispose();
        } catch {
          // Plugin's problem.
        }
      }
      mountDisposables.length = 0;
      throw error;
    }
    instanceRef.current = instance;
    phaseRef.current = phase === "idle" ? "first-mount" : "mounted";

    return () => {
      // Dispose all mount-scoped subscriptions.
      // This includes ctx.data subscriptions auto-tracked by
      // createJsComponentData and author-registered onDispose resources.
      for (const d of mountDisposables) {
        try {
          d.dispose();
        } catch {
          // Plugin's problem — must not block cleanup.
        }
      }
      // Clear in place so the array identity is preserved — the ctx
      // closures (onDispose, createJsComponentData, createJsComponentEvents)
      // closed over this same array object.
      mountDisposables.length = 0;
      // Mark the scope torn down so late onDispose calls dispose
      // immediately rather than pushing into an array that will never
      // be drained again.
      scope.disposed = true;

      // Dispose the instance itself.
      if (instanceRef.current?.dispose) {
        try {
          instanceRef.current.dispose();
        } catch {
          // Plugin's problem.
        }
      }
      instanceRef.current = null;

      // Track StrictMode: if we're in "first-mount", this cleanup is
      // the StrictMode teardown. Otherwise it's a real unmount.
      if (phaseRef.current === "first-mount") {
        phaseRef.current = "strict-cleanup";
      } else {
        phaseRef.current = "idle";
      }
    };
    // Factory identity is the mount trigger — props changes go through update().
    // getBridge is deliberately absent: the bridge is read through a ref
    // (readBridge), so a dormant→active transition no longer disposes and
    // recreates every row's instance. readBridge is stable across bridge
    // publications and changes only with plugin identity, so including it in
    // the dependency array never retriggers the effect on a reload. This is deliberate: the raw
    // getBridge prop DOES change identity when a dormant plugin activates, and
    // depending on it directly disposed and recreated every row's
    // JsComponent instance on the dormant→active transition.
  }, [branded, pluginId, readBridge]);

  // Prop-change path: call update() without remounting.
  useEffect(() => {
    if (instanceRef.current?.update) {
      instanceRef.current.update(slotProps);
    }
  }, [slotProps]);

  return <div ref={containerRef} />;
});
