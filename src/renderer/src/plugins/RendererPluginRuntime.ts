// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Renderer-process plugin runtime coordinator. Owns renderer-side plugin
// wiring state (bridge registry, host-command handlers, snapshot hydration).
//
// Order: configureStore with runtime.middlewares → runtime.bindStore(store)
// → await runtime.start(). bindStore must precede start().

import { ipcEvent } from "@shared/ipcEvents";
import { isPluginKey, type AccessGate } from "@shared/plugins/accessGate";
import {
  mayAccessStore,
  type PluginPhase,
} from "@shared/plugins/pluginLifecycle";
import { resolveDataKey } from "@shared/plugins/resolveDataKey";

import { contributionRegistry } from "./contributionRegistry";
import { rendererDomains } from "./domains";
import { runRendererCommand } from "./domains/runRendererCommand";
import { makeLoggingGate } from "./makeLoggingGate";
import {
  registerPluginBridge,
  unregisterPluginBridge,
} from "./pluginBridgeRegistry";
import {
  createPluginDataRegistry,
  type PluginDataRegistry,
} from "./pluginDataRegistry";
import {
  createPerPluginDataStore,
  type PerPluginDataStore,
} from "./pluginDataStoreAdapter";
import {
  registerPluginDataStore,
  unregisterPluginDataStore,
} from "./pluginDataStoreRegistry";
import {
  removePluginPath,
  setPluginPath,
  setPluginPaths,
} from "./pluginPathRegistry";
import { createRendererPluginPort } from "./pluginPort";
import {
  clearPluginPort,
  reservePluginPortSlot,
  setPluginPortLive,
  setPluginPortUnavailable,
} from "./pluginPortRegistry";
import { createRendererBridge } from "./rendererBridge";
import { loadRendererEntries } from "./rendererEntryLoader";
import {
  getEntry,
  isActivated,
  markActivated,
  markDeactivated,
  getLastSeenEpoch,
  removeEntry,
  setLastSeenEpoch,
  setPendingActivation,
} from "./rendererEntryRegistry";
import { getStoreLabelRegistry, initStoreFacade } from "./storeFacadeSingleton";
import { isHostDataKey } from "./storeLabelRegistry";
// contributionsRegistered removed — page contributions live in the
// contribution registry, not Redux.

import type {
  EventBindingContext,
  RendererEventBinding,
} from "./domains/bindings";
import type {
  DynamicImportFn,
  InstalledPluginEntry,
  PendingActivationReplayFn,
} from "./rendererEntryLoader";
import type { AppStore } from "../state/store";
import type {
  DataHandle,
  Disposable,
  PluginBridge,
  PluginContract,
  PluginLog,
  PluginSource,
  PluginTrust,
} from "@lore-vcs/desktop-plugins-sdk";
import type {
  RendererDataNamespace,
  RendererActivationContext,
} from "@lore-vcs/desktop-plugins-sdk/renderer";
import type { Middleware, Store } from "@reduxjs/toolkit";
import type {
  PluginChannelEnvelope,
  PluginChannelMessage,
} from "@shared/pluginChannel";
import type { PluginRendererEntryPayload } from "@shared/plugins/pluginManagementIpc";

// Action constants dispatched by the bridge-registry middleware for
// main-side broadcast IPC messages.
const PLUGIN_ACCESS_ANNOUNCE_ACTION = "plugins/accessAnnounce";
export const PLUGIN_ACTIVATED_ACTION = "plugins/activated";
export const PLUGIN_DEACTIVATED_ACTION = "plugins/deactivated";
const PLUGIN_PORT_ATTACHED_ACTION = "plugins/portAttached";

export interface PluginAccessAnnouncePayload {
  pluginId: string;
  access: readonly string[];
  // Activation epoch from main, echoed back in the ack so main can
  // discard stale acks from dead activation cycles.
  epoch?: number;
}

export interface PluginActivatedPayload {
  pluginId: string;
  // Manifest version, threaded from main so the renderer activation
  // context carries the real value instead of a fabricated stub.
  version: string;
  // Discovery-time source (bundled / user / dev), threaded from main
  // so the renderer doesn't have to lossy-derive it from trust.
  source: PluginSource;
  access: readonly string[];
  // Manifest trust tier, threaded through so renderer UI can branch
  // without reaching back to main for the manifest.
  trust: PluginTrust;
  // Activation epoch from main, echoed back in the ack so main can
  // discard stale acks from dead activation cycles.
  epoch?: number;
}

export interface PluginDeactivatedPayload {
  pluginId: string;
  // Set only by the deactivation main broadcasts from inside reload(): the
  // replacement bundle is already on its way, so the teardown keeps this
  // plugin's contributions mounted and the reload's commit swaps them. Any
  // other deactivation (disable, uninstall, crash) omits it and drops them.
  reason?: "reload";
}

interface AccessAnnounceAction {
  type: typeof PLUGIN_ACCESS_ANNOUNCE_ACTION;
  payload: PluginAccessAnnouncePayload;
}

interface ActivatedAction {
  type: typeof PLUGIN_ACTIVATED_ACTION;
  payload: PluginActivatedPayload;
}

interface DeactivatedAction {
  type: typeof PLUGIN_DEACTIVATED_ACTION;
  payload: PluginDeactivatedPayload;
}

interface PortAttachedAction {
  type: typeof PLUGIN_PORT_ATTACHED_ACTION;
  payload: { pluginId: string };
}

// Window for the renderer to receive the per-plugin transport port after
// PLUGIN_ACTIVATED. The main-side handoff is synchronous, so this ceiling
// only fires if the IPC was dropped or main skipped the handoff; after it
// the bridge falls back to the broadcast channels.
const PORT_HANDOFF_TIMEOUT_MS = 5000;

// Renderer-side IPC bridge surface; tests swap in a mock.
export interface RendererIpcBridge {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(channel: string, listener: (...args: unknown[]) => void): void;
  off(channel: string, listener: (...args: unknown[]) => void): void;
}

export interface RendererPluginRuntimeDeps {
  ipcRenderer: RendererIpcBridge;
  // Module resolution for renderer entries, forwarded to the loader. Tests
  // swap in a stub rather than producing loadable bundles on disk; production
  // omits it and the loader uses the real timed import().
  importRendererEntry?: DynamicImportFn;
}

// Action types accepted by the registry-middleware delegate.
type RegistryAction =
  | AccessAnnounceAction
  | ActivatedAction
  | DeactivatedAction
  | PortAttachedAction
  | { type: string };

// Streaming host-command invoke envelope (main → renderer).
interface HostCommandStreamInvokeEnvelope {
  callId: string;
  name: string;
  args: unknown;
  callerPluginId?: string;
}

// Renderer-process counterpart of MainPluginRuntime.
export class RendererPluginRuntime {
  store: AppStore | null = null;

  private started = false;
  private boundIpcListeners = false;
  private hostCommandHandlersAttached = false;
  private storeHandlersAttached = false;
  private windowMessageListener: ((event: MessageEvent) => void) | null = null;

  // In-flight streaming host-command invocations. Keyed by callId so
  // cancel frames and shutdown can abort them cleanly.
  private readonly streamingCancellers: Record<string, () => void> =
    Object.create(null);

  // Per-subscriptionId disposable for active store label subscriptions
  // from main-side plugins.
  private readonly storeSubscriptions: Record<string, Disposable> =
    Object.create(null);

  // Per-plugin access gate. Built at boot for every installed plugin
  // (manifest-derived), upgraded on PLUGIN_ACTIVATED (announced grants),
  // and restored to manifest-derived on PLUGIN_DEACTIVATED. Keyed by
  // externally-supplied plugin ids, so null-prototype avoids
  // prototype-name collisions.
  private readonly pluginGates: Record<string, AccessGate> =
    Object.create(null);

  // Last access list main announced per plugin. The post-boot renderer-entry
  // push carries no access list, so a load after boot reuses the grants main
  // last announced for that id. An unload drops the entry with the rest of the
  // id's bookkeeping in removeInstalledPlugin; a reload carries it across its
  // unload half (see handleReload). Keyed by externally-supplied plugin ids, so
  // null-prototype avoids prototype-name collisions.
  private readonly lastSeenAccess: Record<string, readonly string[]> =
    Object.create(null);

  // Renderer-side lifecycle phase map, mirroring main's single-oracle
  // pattern. Liveness checks (e.g. "may this plugin pull store data?")
  // read from here, NOT from gate presence — gates are now minted at boot
  // for every installed plugin.
  private readonly phases: Record<string, PluginPhase> = Object.create(null);

  // Per-plugin handoff timers + warn dedup. Keyed by externally-supplied
  // plugin ids, so null-prototype avoids prototype-name collisions.
  private readonly handoffTimers: Record<
    string,
    ReturnType<typeof setTimeout>
  > = Object.create(null);
  private readonly fallbackWarned: Record<string, true> = Object.create(null);

  // Installed plugin descriptors from the boot snapshot. Retained so a
  // renderer reload can re-run every plugin's register() without
  // re-fetching the snapshot.
  private installedPlugins: readonly InstalledPluginEntry[] = [];

  // Snapshot pluginPaths, retained so the loader can detect version skew
  // (plugins exist but installedPlugins is missing from the snapshot).
  // Keyed by externally-supplied plugin ids, so null-prototype avoids
  // prototype-name collisions.
  private snapshotPluginPaths: Record<string, string> = Object.create(null);

  // Tail of the in-flight renderer-entry message chain per plugin. Keyed by
  // externally-supplied plugin ids, so null-prototype avoids prototype-name
  // collisions.
  private readonly rendererEntryChains: Record<string, Promise<void>> =
    Object.create(null);

  // In-flight teardown per plugin, published by every caller of
  // teardownPlugin. The middleware cannot await, so an unload arriving
  // behind a PLUGIN_DEACTIVATED reads it here: deactivate() of the old
  // instance must finish before a reload imports the replacement bundle.
  // Keyed by externally-supplied plugin ids, so null-prototype avoids
  // prototype-name collisions.
  private readonly teardownInFlight: Record<string, Promise<void>> =
    Object.create(null);

  // Set by a reload's reasoned deactivation; while it is set, the unload push
  // retire emits in the same sequence must not drop the kept contributions.
  // Cleared when the staged rebuild commits (it disposes them itself), by an
  // unreasoned teardown (disable, unlink, uninstall — which disposes them),
  // and on shutdown. Keyed by externally-supplied plugin ids, so
  // null-prototype avoids prototype-name collisions.
  private readonly reloadDeferred: Record<string, true> = Object.create(null);

  // Bumped on every teardown. A staged load commits only if no teardown ran
  // since it started: an older rebuild's import can resolve after a newer
  // cycle has begun, or after a disable, and mounting it then would put a
  // superseded bundle on screen, clear the deferral a live cycle owns, and ack
  // a generation main has moved past. Keyed by externally-supplied plugin ids,
  // so null-prototype avoids prototype-name collisions.
  private readonly lifecycle: Record<string, number> = Object.create(null);

  // Renderer-side plugin data registry. Owns plugin-exposed data keys
  // (expose/get/on) for the renderer process. Created once per runtime
  // lifetime; plugins register keys via ctx.data.expose() in activate().
  private dataRegistry: PluginDataRegistry = createPluginDataRegistry();

  // Per-plugin data stores, keyed by pluginId. Each store resolves its
  // gate lazily via an accessor, so it survives gate upgrades (manifest →
  // announced → activated) without recreation. Created once at boot and
  // stable across dormant→active transitions; only genuinely disposed on
  // PLUGIN_DEACTIVATED (then restored fresh for the dormant state).
  private readonly perPluginStores: Record<string, PerPluginDataStore> =
    Object.create(null);

  // Reverse data subscriptions: main-side plugins subscribing to renderer-
  // owned keys. Keyed by subId. Each entry holds the registry disposable
  // so we can tear down on rdata-unsubscribe or owner deactivation.
  // callerId is the main-side plugin that issued the subscribe — needed to
  // route rdata-sub-end back through the correct IPC envelope.
  private readonly reverseDataSubs: Record<
    string,
    { dispose(): void; targetPluginId: string; callerId: string }
  > = Object.create(null);

  private readonly deps: RendererPluginRuntimeDeps;

  constructor(deps: RendererPluginRuntimeDeps) {
    this.deps = deps;
  }

  getIpcRenderer(): RendererIpcBridge {
    return this.deps.ipcRenderer;
  }

  // Plugin middlewares consumed by configureStore via spread.
  get middlewares(): readonly Middleware[] {
    return [
      this.bridgeRegistryMiddleware,
      this.contributionsMiddleware,
      this.eventBridgeMiddleware,
    ];
  }

  // Required before start().
  bindStore(store: AppStore): void {
    this.store = store;
  }

  // Replays an activation that arrived before the entry's register()
  // succeeded. Boot and the post-boot load path hand the loader this same
  // property so the two cannot drift. Arrow-property so it captures `this`
  // when passed by reference.
  private replayPendingActivation: PendingActivationReplayFn = (
    pluginId,
    epoch,
    bridge,
    version,
    source,
    trust
  ) => {
    this.runActivateHook(pluginId, epoch, bridge, version, source, trust);
  };

  // Idempotent — installs IPC listeners, handlers, and hydrates the snapshot.
  async start(): Promise<void> {
    if (this.started) return;
    if (!this.store) {
      throw new Error(
        "RendererPluginRuntime.start() requires bindStore(store) to be called first"
      );
    }
    this.started = true;

    // Data plane (rendererBridge data.get/on + main-tier store invokes) requires the facade before any plugin can run.
    initStoreFacade(this.store);

    this.installBridgeRegistryIpcListeners();
    this.startHostCommandHandlers();
    this.startStoreHandlers();
    await this.hydrateSnapshot();

    // Every installed plugin needs a gate and data store so its renderer
    // contributions (JsComponents, etc.) can call ctx.data.get() even
    // before the plugin's backend activates. hydrateSnapshot already
    // built gates/stores for active and announced plugins via the
    // middleware; this loop fills in the dormant ones.
    this.ensureBootGatesAndStores();

    // Renderer entries must load after hydrateSnapshot: setPluginPaths()
    // runs inside hydration, and getPluginPath() returns null before it,
    // which would produce wrong dev-mode /@fs/ URLs.
    await loadRendererEntries(this.installedPlugins, {
      pluginPathCount: Object.keys(this.snapshotPluginPaths).length,
      // Replay pending activations that arrived during hydrateSnapshot
      // before the entry was loaded.
      onPendingActivation: this.replayPendingActivation,
      importFn: this.deps.importRendererEntry,
    });
  }

  // Symmetric teardown. Not used in production (renderer exits) but lets
  // tests reset between runs.
  async shutdown(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.boundIpcListeners = false;
    this.hostCommandHandlersAttached = false;
    this.storeHandlersAttached = false;
    // Abort all in-flight streaming host-command invocations.
    for (const callId of Object.keys(this.streamingCancellers)) {
      this.streamingCancellers[callId]();
      delete this.streamingCancellers[callId];
    }
    // Dispose all active store subscriptions from main-side plugins.
    for (const key of Object.keys(this.storeSubscriptions)) {
      this.storeSubscriptions[key].dispose();
      delete this.storeSubscriptions[key];
    }
    for (const id of Object.keys(this.handoffTimers)) {
      this.clearHandoffTimer(id);
    }
    for (const id of Object.keys(this.fallbackWarned)) {
      delete this.fallbackWarned[id];
    }
    for (const id of Object.keys(this.pluginGates)) {
      delete this.pluginGates[id];
    }
    for (const id of Object.keys(this.phases)) {
      delete this.phases[id];
    }
    // Dropped, not awaited: shutdown must not block on a plugin's
    // deactivate(), and the chain's own catch already contains any failure.
    for (const id of Object.keys(this.rendererEntryChains)) {
      delete this.rendererEntryChains[id];
    }
    for (const id of Object.keys(this.teardownInFlight)) {
      delete this.teardownInFlight[id];
    }
    for (const id of Object.keys(this.reloadDeferred)) {
      delete this.reloadDeferred[id];
    }
    for (const id of Object.keys(this.lifecycle)) {
      delete this.lifecycle[id];
    }
    for (const id of Object.keys(this.lastSeenAccess)) {
      delete this.lastSeenAccess[id];
    }
    if (this.windowMessageListener && typeof window !== "undefined") {
      window.removeEventListener("message", this.windowMessageListener);
      this.windowMessageListener = null;
    }
    this.installedPlugins = [];
    this.snapshotPluginPaths = Object.create(null);
    // Fresh registry for the next start() cycle — old expose() handles are
    // orphaned (the renderer process is gone in production; in tests the
    // entries are reset separately).
    this.dataRegistry = createPluginDataRegistry();
    // Clear the module-level contribution registry so slot contributions
    // don't survive across start()/shutdown() cycles in tests.
    contributionRegistry.clear();
    // Dispose all reverse data subscriptions from main-side plugins.
    for (const subId of Object.keys(this.reverseDataSubs)) {
      this.reverseDataSubs[subId].dispose();
      delete this.reverseDataSubs[subId];
    }
    // Dispose all per-plugin stores (tears down mirror channel subs).
    for (const id of Object.keys(this.perPluginStores)) {
      unregisterPluginDataStore(id);
      this.perPluginStores[id].dispose();
      delete this.perPluginStores[id];
    }
  }

  // -- bridge registry subsystem ------------------------------------------

  private clearHandoffTimer(pluginId: string): void {
    const handle = this.handoffTimers[pluginId];
    if (handle) {
      clearTimeout(handle);
      delete this.handoffTimers[pluginId];
    }
  }

  private scheduleHandoffTimeout(pluginId: string): void {
    this.clearHandoffTimer(pluginId);
    this.handoffTimers[pluginId] = setTimeout(() => {
      delete this.handoffTimers[pluginId];
      setPluginPortUnavailable(pluginId);
      if (!this.fallbackWarned[pluginId]) {
        this.fallbackWarned[pluginId] = true;
        console.warn(
          `[plugins/transport] ${pluginId} port unavailable, falling back to IPC`
        );
      }
    }, PORT_HANDOFF_TIMEOUT_MS);
  }

  private installBridgeRegistryIpcListeners(): void {
    this.installBridgeRegistryIpcListenersWithDispatch((action) => {
      this.store?.dispatch(action as never);
    });
  }

  // Variant for the legacy factory: tests drive the middleware without
  // runtime.start(), so IPC listeners must dispatch through the provided
  // storeApi rather than the runtime's bound store.
  installBridgeRegistryIpcListenersForLegacyFactory(storeApi: {
    dispatch: (action: never) => unknown;
  }): void {
    this.installBridgeRegistryIpcListenersWithDispatch((action) => {
      storeApi.dispatch(action as never);
    });
  }

  private installBridgeRegistryIpcListenersWithDispatch(
    dispatch: (action: unknown) => void
  ): void {
    if (this.boundIpcListeners) return;
    this.boundIpcListeners = true;

    const ipc = this.deps.ipcRenderer;
    ipc.on(ipcEvent.PLUGIN_ACCESS_ANNOUNCE, ((
      payload: PluginAccessAnnouncePayload
    ) => {
      dispatch({ type: PLUGIN_ACCESS_ANNOUNCE_ACTION, payload });
    }) as (...args: unknown[]) => void);
    ipc.on(ipcEvent.PLUGIN_ACTIVATED, ((payload: PluginActivatedPayload) => {
      dispatch({ type: PLUGIN_ACTIVATED_ACTION, payload });
    }) as (...args: unknown[]) => void);
    ipc.on(ipcEvent.PLUGIN_DEACTIVATED, ((
      payload: PluginDeactivatedPayload
    ) => {
      dispatch({ type: PLUGIN_DEACTIVATED_ACTION, payload });
    }) as (...args: unknown[]) => void);

    // Post-boot renderer-entry push: main tells the renderer to import,
    // drop, or re-import one plugin's entry bundle. Not routed through
    // Redux — no slice reflects it, and the handling is asynchronous.
    ipc.on(ipcEvent.PLUGIN_RENDERER_ENTRY, ((
      payload: PluginRendererEntryPayload
    ) => {
      if (!payload || typeof payload.pluginId !== "string") {
        console.warn(
          "[plugins] renderer entry: dropping payload without a pluginId"
        );
        return;
      }
      this.enqueueRendererEntry(payload);
    }) as (...args: unknown[]) => void);

    // Per-plugin transport port handoff. The preload forwards PLUGIN_PORT
    // IPC into the main world via window.postMessage because contextBridge
    // can't transparently bridge a MessagePort through a listener argument.
    if (typeof window !== "undefined") {
      const listener = (event: MessageEvent) => {
        const data = event.data as
          | { __pluginPortIpc?: true; pluginId?: string }
          | null
          | undefined;
        if (!data || data.__pluginPortIpc !== true) return;
        if (typeof data.pluginId !== "string") return;
        const ports = event.ports;
        if (!ports || ports.length === 0) return;
        const port = createRendererPluginPort(ports[0]);
        this.clearHandoffTimer(data.pluginId);
        setPluginPortLive(data.pluginId, port);
        dispatch({
          type: PLUGIN_PORT_ATTACHED_ACTION,
          payload: { pluginId: data.pluginId },
        });
      };
      this.windowMessageListener = listener;
      window.addEventListener("message", listener);
    }

    // Route data-sub-next / data-sub-end channel messages to the per-plugin
    // store's mirror cache. The rendererBridge's own channel listener handles
    // call-* and event kinds; data-sub-* is runtime-level because the store
    // lives on the runtime, not the bridge.
    //
    // Also handles reverse-direction data messages from main: rdata-subscribe,
    // rdata-unsubscribe, rdata-get. These let main-side plugins read
    // renderer-owned data keys. Identified by message kind (not a sentinel
    // pluginId) — the envelope carries the real caller plugin id so replies
    // echo it back for ownership validation on the main side.
    ipc.on(ipcEvent.PLUGIN_MESSAGE_TO_RENDERER, ((
      envelope: PluginChannelEnvelope
    ) => {
      if (!envelope || typeof envelope.pluginId !== "string") return;
      const msg = envelope.message;
      if (!msg) return;

      // Reverse-direction data messages from main carry the subscribing
      // plugin's real id. Identified by message kind, not a sentinel.
      if (
        msg.kind === "rdata-subscribe" ||
        msg.kind === "rdata-unsubscribe" ||
        msg.kind === "rdata-get"
      ) {
        this.handleReverseDataMessage(envelope.pluginId, msg);
        return;
      }

      const store = this.perPluginStores[envelope.pluginId];
      if (!store) return;
      if (msg.kind === "data-sub-next") {
        store.handleDataSubNext(
          (msg as { subId: string; value: unknown }).subId,
          (msg as { subId: string; value: unknown }).value
        );
      } else if (msg.kind === "data-sub-end") {
        const m = msg as { subId: string; reason: string };
        store.handleDataSubEnd(m.subId, m.reason);
      } else if (msg.kind === "data-next") {
        const m = msg as { callId: string; value: unknown; exposed: boolean };
        store.handleDataNext(m.callId, m.value, m.exposed);
      } else if (msg.kind === "call-error") {
        // call-error is a shared frame kind: rendererBridge uses it for
        // command call ids, and the data store uses it for data-get call
        // ids. Both listeners see every message. The store only acts on
        // call ids it owns (membership check in pendingGets), so passing
        // every call-error here is safe — unknown ids are no-ops.
        const m = msg as { callId: string; error: string };
        store.handleDataError(m.callId, m.error);
      }
    }) as (...args: unknown[]) => void);
  }

  // Arrow-property so it captures `this` for the legacy factory shim.
  bridgeRegistryMiddleware: Middleware =
    (_storeApi) => (next) => (action: unknown) => {
      const a = action as RegistryAction;
      if (a.type === PLUGIN_ACCESS_ANNOUNCE_ACTION) {
        // Early access announcement: build the gate and ack readiness so
        // main-side data ops inside activate() can proceed. The bridge is
        // NOT built here — it stays tied to PLUGIN_ACTIVATED (lifecycle
        // semantics unchanged).
        const { pluginId, access, epoch } = (a as AccessAnnounceAction).payload;
        this.pluginGates[pluginId] = makeLoggingGate(pluginId, access);
        this.lastSeenAccess[pluginId] = access;
        this.syncDescriptorAccess(pluginId, access);
        // Ensure a store exists alongside the gate. A gate without a store
        // is a half-built plugin — dormant JsComponents that call
        // ctx.data.get() need the store to route reads.
        this.ensurePluginStore(pluginId);
        // Announce marks the start of the activation window — main has
        // already set its phase to "activating" and is about to call
        // activate(). Host-key reads from inside activate() are legitimate
        // and expected, so the renderer must mirror the phase so
        // checkStoreAccess admits them (via mayAccessStore).
        this.phases[pluginId] = "activating";
        // Echo epoch so main can match this ack to the current activation
        // cycle and discard stale acks from dead cycles.
        this.deps.ipcRenderer.send(ipcEvent.PLUGIN_ACTIVATED_ACK, {
          pluginId,
          epoch,
        });
      } else if (a.type === PLUGIN_ACTIVATED_ACTION) {
        const { pluginId, version, source, access, trust, epoch } = (
          a as ActivatedAction
        ).payload;
        const numericEpoch = epoch ?? 0;

        // Epoch gating: ignore activations older than the last seen.
        const lastEpoch = getLastSeenEpoch(pluginId);
        if (lastEpoch !== undefined && numericEpoch < lastEpoch) {
          return next(action);
        }
        setLastSeenEpoch(pluginId, numericEpoch);

        reservePluginPortSlot(pluginId);
        this.scheduleHandoffTimeout(pluginId);
        void this.deps.ipcRenderer
          .invoke(ipcEvent.PLUGIN_REQUEST_PORT, { pluginId })
          .catch(() => {
            // Benign — the timeout marks the slot unavailable and falls
            // back to broadcast IPC.
          });
        if (!this.store) {
          throw new Error(
            `[plugins] runtime.store not bound when activating ${pluginId} — call runtime.bindStore(store) after configureStore()`
          );
        }
        // Idempotent: announce may have already built the gate; replace
        // it so the ACTIVATED path is self-sufficient for late-joining
        // renderers that missed the announce.
        this.pluginGates[pluginId] = makeLoggingGate(pluginId, access);
        this.lastSeenAccess[pluginId] = access;
        this.syncDescriptorAccess(pluginId, access);
        this.phases[pluginId] = "active";
        const bridge = createRendererBridge({
          pluginId,
          access,
          store: this.store,
        });
        registerPluginBridge(pluginId, bridge);
        // Ensure a store exists. The gate accessor resolves lazily, so the
        // store automatically sees the upgraded gate without recreation.
        this.ensurePluginStore(pluginId);
        // Ack so main's readiness barrier releases queued data ops.
        // Idempotent: announce already acked, but a renderer that missed
        // the announce (loaded later) needs this ack.
        this.deps.ipcRenderer.send(ipcEvent.PLUGIN_ACTIVATED_ACK, {
          pluginId,
          epoch,
        });

        // --- Renderer entry activate() hook ---
        // Idempotent: if PLUGIN_ACCESS_ANNOUNCE already ran for this
        // plugin in this process, isActivated() is true and we skip.
        if (!isActivated(pluginId)) {
          const entry = getEntry(pluginId);
          if (entry) {
            this.runActivateHook(
              pluginId,
              numericEpoch,
              bridge,
              version,
              source,
              trust
            );
          } else {
            // Entry not yet loaded (hydrate-before-load ordering hazard).
            // Record the activation so the loader can replay it once the
            // entry's register() succeeds.
            setPendingActivation(
              pluginId,
              numericEpoch,
              bridge,
              version,
              source,
              trust
            );
          }
        }
      } else if (a.type === PLUGIN_DEACTIVATED_ACTION) {
        const { pluginId, reason } = (a as DeactivatedAction).payload;
        // Fire-and-forget: Redux middleware must stay synchronous, and
        // teardownPlugin does every observable step before its first await.
        // Published via trackTeardown so an unload arriving behind this one
        // waits for the old deactivate() instead of racing it.
        this.trackTeardown(
          pluginId,
          this.teardownPlugin(pluginId, reason === "reload")
        );
      }
      return next(action);
    };

  // Publishes a teardown so a later unload for the same id can wait on it.
  // Only the latest owner clears the slot — a teardown started while this
  // one ran owns it now, and the map must not grow forever.
  //
  // then(clear, clear) rather than finally(): a rejected teardown must still
  // free the slot, and must not escape as an unhandled rejection from here —
  // the awaiting unload (or the entry chain's catch) owns the error.
  // Returns the teardown it published so a caller can both register and
  // await it in one step.
  private trackTeardown(
    pluginId: string,
    teardown: Promise<void>
  ): Promise<void> {
    this.teardownInFlight[pluginId] = teardown;
    const clear = () => {
      if (this.teardownInFlight[pluginId] === teardown) {
        delete this.teardownInFlight[pluginId];
      }
    };
    void teardown.then(clear, clear);
    return teardown;
  }

  // Tears a plugin back down to dormant (loaded). Everything observable —
  // phase demotion, contribution/registry disposal, gate+store restore —
  // happens synchronously before the first await; the returned promise only
  // settles once deactivate() and bridge disposal finish. The middleware
  // cannot await it, so it publishes it through trackTeardown — a post-boot
  // reload waits there so the new bundle is never imported while the old
  // deactivate() is still in flight.
  //
  // keepContributions defers the contribution disposal to the reload that
  // caused this teardown: the replacement bundle's register() is staged and
  // commits the swap, so the UI that was working stays up until a rebuild
  // has proved itself — and survives a broken one. What is left mounted is
  // inert (bridge disposed, store restored fresh), exactly like a dormant
  // plugin's boot-time UI.
  private teardownPlugin(
    pluginId: string,
    keepContributions: boolean
  ): Promise<void> {
    this.clearHandoffTimer(pluginId);
    delete this.fallbackWarned[pluginId];
    this.lifecycle[pluginId] = (this.lifecycle[pluginId] ?? 0) + 1;
    // Demote to "loaded" immediately so store-invoke liveness checks
    // refuse new requests before any async teardown runs.
    this.phases[pluginId] = "loaded";

    // Capture the epoch at deactivation time for the race guard.
    const epochAtDeactivation = getLastSeenEpoch(pluginId);

    const entry = getEntry(pluginId);
    const bridge = unregisterPluginBridge(pluginId);
    // Decided before the keep-the-UI branch below drops the entry: the hook
    // still has to run against the instance being torn down.
    const deactivatingEntry =
      entry?.deactivate && isActivated(pluginId) ? entry : null;

    if (keepContributions) {
      // The old entry is dead once deactivate() has been handed its local
      // reference, and dropping it here is what makes the replacement's
      // PLUGIN_ACTIVATED park as a pending activation instead of re-running
      // this bundle against the new instance's bridge. retire's unload push
      // used to do this, and that push must no longer reach the kept
      // contributions — hence the flag.
      removeEntry(pluginId);
      this.reloadDeferred[pluginId] = true;
    } else {
      delete this.reloadDeferred[pluginId];
    }

    if (deactivatingEntry) {
      markDeactivated(pluginId);
      // Contributions first: they are UI, so removing them before the
      // bridge prevents a mid-teardown render from reaching a disposed
      // bridge.
      if (!keepContributions) {
        contributionRegistry.disposePlugin(pluginId);
      }
      this.dataRegistry.disposePlugin(pluginId);
      // Sweep reverse subs owned by the deactivating plugin. Runs
      // AFTER disposePlugin so the registry's own end handlers fire
      // first (removeKey → onEnd → endReverseSub → deletes the entry).
      // By the time this loop runs, already-signalled entries are gone
      // because endReverseSub deletes before disposing — that is the
      // intended interaction, not an accident. This sweep catches only
      // entries the registry could NOT signal: parked subscribers for
      // keys the plugin never exposed.
      this.sweepReverseSubsForPlugin(pluginId);
      this.disposePluginStore(pluginId);
      // A deactivated plugin returns to dormant (loaded) on the main
      // side and must remain addressable so a later ctx.data.get()
      // can wake it again. Rebuild the manifest-derived gate and a
      // fresh store to keep the data plane open.
      this.restoreBootGateAndStore(pluginId);
      // Sequence: deactivate() runs while the bridge is still alive,
      // then bridge.dispose() runs after it settles. The middleware
      // stays synchronous — the async work is fire-and-forget.
      //
      // Renderer half of the DeactivationContext decision: renderer
      // deactivate() previously received nothing at all, so a renderer
      // plugin had no way to log during teardown.
      return (async () => {
        try {
          await deactivatingEntry.deactivate!({
            log: buildBridgeLog(bridge, pluginId),
          });
        } catch (err) {
          // console.error, not warn: main logs the same semantic event —
          // a plugin's deactivate() failing — at error severity
          // (pluginLoader.ts `deactivate-failed`). One event, one
          // severity, so a severity filter cannot show one half of a
          // teardown failure and hide the other.
          console.error(
            `[plugins] deactivate() threw for pluginId=${pluginId}:`,
            err instanceof Error ? err.message : err
          );
        } finally {
          // Epoch guard: if a newer activation arrived while
          // deactivate() was in flight, do NOT dispose the new
          // bridge — it belongs to the new epoch. The transport port
          // belongs to the newer epoch too, so clearing it here would
          // wipe the replacement instance's live port.
          const currentEpoch = getLastSeenEpoch(pluginId);
          if (
            currentEpoch === undefined ||
            currentEpoch === epochAtDeactivation
          ) {
            bridge?.dispose();
            clearPluginPort(pluginId);
          }
        }
      })();
    } else {
      markDeactivated(pluginId);
      if (!keepContributions) {
        contributionRegistry.disposePlugin(pluginId);
      }
      this.dataRegistry.disposePlugin(pluginId);
      // See comment on the deactivate-hook branch above.
      this.sweepReverseSubsForPlugin(pluginId);
      this.disposePluginStore(pluginId);
      // See comment above — dormant plugins stay addressable.
      this.restoreBootGateAndStore(pluginId);
      bridge?.dispose();
      clearPluginPort(pluginId);
      return Promise.resolve();
    }
  }

  // -- post-boot renderer entry (load / unload / reload) ------------------

  // Messages for one plugin are serialised so an unload still running
  // deactivate() never overlaps the next load's import; different plugins
  // proceed independently because each has its own chain.
  private enqueueRendererEntry(payload: PluginRendererEntryPayload): void {
    const id = payload.pluginId;
    const prev = this.rendererEntryChains[id] ?? Promise.resolve();
    // Annotated because the .finally() callback closes over `run` — without
    // it the initializer would be circularly inferred.
    const run: Promise<void> = prev
      .then(() => this.applyRendererEntry(payload))
      .catch((err: unknown) => {
        console.error(
          `[plugins] renderer entry ${payload.action} failed pluginId=${id}:`,
          err instanceof Error ? err.message : err
        );
      })
      .finally(() => {
        // Only the tail clears the key; a message enqueued while this one
        // ran owns the slot now, and the map must not grow forever.
        if (this.rendererEntryChains[id] === run) {
          delete this.rendererEntryChains[id];
        }
      });
    this.rendererEntryChains[id] = run;
  }

  private async applyRendererEntry(
    payload: PluginRendererEntryPayload
  ): Promise<void> {
    // shutdown() is test-only, but a message already queued when it ran must
    // not rebuild gates, stores and entries for a runtime that is gone.
    if (!this.started) return;

    switch (payload.action) {
      case "load":
        await this.handleLoad(payload);
        break;
      case "unload":
        await this.handleUnload(payload.pluginId, false);
        break;
      case "reload":
        await this.handleReload(payload);
        break;
      default:
        console.warn(
          `[plugins] renderer entry: unknown action "${String(payload.action)}" for pluginId=${payload.pluginId}`
        );
    }
  }

  // Main announces the current grants before the reload push, so the unload
  // half must not throw them away: it drops a dormant plugin's bookkeeping,
  // and the load half would then mint an empty gate until PLUGIN_ACTIVATED
  // lands, denying every data.get in between. Restored only if nothing newer
  // took the slot — an announce for the replacement instance can land while
  // the old deactivate() is in flight, and that list is the fresher one. A
  // plain unload still forgets the grants.
  //
  // Both halves run in keep-the-UI mode: the unload leaves the previous
  // bundle's contributions mounted and the load stages the replacement's,
  // committing the swap in one tick. A rebuild that cannot import, brand-check
  // or register therefore reports its error against a UI that still works
  // rather than a blank one.
  private async handleReload(
    payload: PluginRendererEntryPayload
  ): Promise<void> {
    const pluginId = payload.pluginId;
    const announced = this.lastSeenAccess[pluginId];
    await this.handleUnload(pluginId, true);
    if (announced && !this.lastSeenAccess[pluginId]) {
      this.lastSeenAccess[pluginId] = announced;
    }
    await this.handleLoad(payload);
  }

  // Every post-boot entry push stages its registration, `load` included: main
  // sends `load` rather than `reload` whenever the previous renderer load
  // never acked, so the rebuild that follows a failed one arrives here — over
  // contributions the failed reload deliberately left mounted. Staged, the
  // commit disposes those and flushes the replacement's in one tick; unstaged
  // it would register the new bundle's on top of them. Boot does not stage:
  // there is nothing mounted to replace.
  private async handleLoad(payload: PluginRendererEntryPayload): Promise<void> {
    const pluginId = payload.pluginId;
    if (!payload.renderer) {
      console.warn(
        `[plugins] renderer entry load for pluginId=${pluginId} carries no renderer path — nothing to import`
      );
      return;
    }

    // A live entry means register() already ran, and running it again would
    // duplicate every contribution it provides. Tear the old one down first
    // rather than load over it.
    if (getEntry(pluginId)) {
      await this.handleUnload(pluginId, true);
    }

    if (payload.pluginPath) {
      setPluginPath(pluginId, payload.pluginPath);
    }

    // The push carries no access list. Main re-announces the current
    // manifest's grants (ACCESS_ANNOUNCE, then ACTIVATED) before every load or
    // reload push it sends, so the announced list is the fresher manifest view
    // and wins: a replacement or dev reload whose access list changed must not
    // be handed the grants of the version it replaced. The boot descriptor is
    // the fallback for an id main has not announced in this process, and a
    // brand-new id starts empty until Phase A announces.
    const access =
      this.lastSeenAccess[pluginId] ??
      this.installedPlugins.find((p) => p.pluginId === pluginId)?.access ??
      [];
    const entry: InstalledPluginEntry = {
      pluginId,
      access,
      renderer: payload.renderer,
    };
    this.registerInstalledPlugin(entry);

    // Captured after the unload half above, so it is this rebuild's own cycle:
    // any teardown from here on supersedes it.
    const token = this.lifecycle[pluginId] ?? 0;

    await loadRendererEntries([entry], {
      generation: payload.generation,
      onPendingActivation: this.replayPendingActivation,
      staged: true,
      isCurrent: () => (this.lifecycle[pluginId] ?? 0) === token,
      onCommitted: (id) => {
        delete this.reloadDeferred[id];
      },
      importFn: this.deps.importRendererEntry,
    });
  }

  // keepContributions is the reload path: the previous bundle's contributions
  // outlive this unload and the staged load commits over them. A plain unload
  // (unlink, disable) passes false and drops them here.
  private async handleUnload(
    pluginId: string,
    keepContributions: boolean
  ): Promise<void> {
    // Three cases, decided synchronously:
    //   - a PLUGIN_DEACTIVATED teardown is already running the old
    //     instance's deactivate() — adopt it, because the replacement bundle
    //     must not be imported until that hook settles;
    //   - the entry is still live and owns the registered bridge — run the
    //     full teardown ourselves, published the same way so an unload queued
    //     behind this one waits for it too;
    //   - nothing to tear down (already deactivated, or never activated) —
    //     the bridge, gate, phase and store on record can already belong to
    //     the next instance, so only the dead entry's register()-time
    //     contributions are ours to drop. teardownPlugin's unconditional
    //     unregisterPluginBridge + dispose() would kill the new bridge.
    const inFlight = this.teardownInFlight[pluginId];
    const teardown =
      inFlight ??
      (isActivated(pluginId)
        ? this.trackTeardown(
            pluginId,
            this.teardownPlugin(pluginId, keepContributions)
          )
        : null);
    // Run for every plain unload, not just the no-teardown case: a teardown of
    // our own has already disposed them synchronously, so this is a no-op.
    // Skipped while a reload's reasoned deactivation is pending — main emits
    // this push from inside retire(), in the same sequence as that
    // deactivation, with no way to mark it as part of a reload. The unreasoned
    // deactivation that precedes a genuine disable/unlink/uninstall clears the
    // flag, so those still drop the UI here.
    if (!keepContributions && !this.reloadDeferred[pluginId]) {
      contributionRegistry.disposePlugin(pluginId);
    }
    // Before the await: a PLUGIN_ACTIVATED that lands while the old
    // deactivate() is still running must find no entry, so it parks as a
    // pending activation for the replacement bundle instead of re-running the
    // dead one against the new instance's bridge. teardownPlugin captured its
    // entry reference synchronously above, so it is unaffected.
    removeEntry(pluginId);
    if (teardown) await teardown;
    removePluginPath(pluginId);
    // removeInstalledPlugin drops the gate, phase, data store and recorded
    // grants, all of which belong to the next instance once its
    // PLUGIN_ACTIVATED has landed — so it is skipped while main is
    // mid-(re)activation. It is skipped for a deferred reload too: the
    // contributions still mounted address this id, and a kept slot whose data
    // store vanished renders as a failed plugin until the replacement
    // activates. The reasoned teardown already left a dormant gate and a fresh
    // store behind, the announce that follows re-points the access, and
    // ensurePluginStore is idempotent, so the replacement instance reuses
    // them. The unreasoned teardown remains the terminal cleanup: it clears
    // the deferral, and the unload behind it drops the id here.
    if (
      !this.reloadDeferred[pluginId] &&
      (!this.phases[pluginId] || this.phases[pluginId] === "loaded")
    ) {
      this.removeInstalledPlugin(pluginId);
    }
  }

  // Runs a renderer entry's activate() hook asynchronously. Called from
  // the middleware (on PLUGIN_ACTIVATED) and from the entry loader (pending
  // activation replay). Fire-and-forget: errors are logged and contained.
  //
  // Decision: a failed activate() leaves the bridge alive. The bridge is
  // the plugin's communication channel — tearing it down on a failed
  // activate() would leave the plugin unable to recover or report errors.
  // The plugin's deactivate() will still run on PLUGIN_DEACTIVATED, giving
  // it a chance to clean up whatever partial state activate() left behind.
  runActivateHook(
    pluginId: string,
    _epoch: number,
    bridge: PluginBridge,
    version: string,
    source: PluginSource,
    _trust: PluginTrust
  ): void {
    const entry = getEntry(pluginId);
    if (!entry?.activate) {
      markActivated(pluginId);
      return;
    }

    markActivated(pluginId);

    const pluginStore = this.perPluginStores[pluginId] ?? null;
    // ensurePluginStore runs before every path that reaches here
    // (PLUGIN_ACTIVATED handler, ensureBootGatesAndStores, pending
    // activation replay). A null store is structurally unreachable.
    if (!pluginStore && import.meta.env.DEV) {
      console.warn(
        `[plugins] runActivateHook: no data store for pluginId="${pluginId}". ` +
          `expose() handles will not be tracked — data.set() will be inert.`
      );
    }
    const pluginGates = this.pluginGates;
    const ctx = buildRendererActivationContext(
      pluginId,
      version,
      source,
      bridge,
      this.dataRegistry,
      () => pluginGates[pluginId] ?? null,
      pluginStore,
      pluginStore
        ? (key, handle) => pluginStore.trackHandle(key, handle)
        : undefined
    );

    void (async () => {
      try {
        await entry.activate!(ctx);
      } catch (err) {
        console.warn(
          `[plugins] activate() threw for pluginId=${pluginId}:`,
          err instanceof Error ? err.message : err
        );
      }
    })();
  }

  // Accessor for the renderer-side plugin data registry. Used by tests and
  // the entry loader for pending activation replay.
  getDataRegistry(): PluginDataRegistry {
    return this.dataRegistry;
  }

  // Builds a manifest-derived gate and data store for every installed
  // plugin that doesn't already have one. Called once during start(),
  // after hydrateSnapshot (which builds gates/stores for active and
  // announced plugins) and before loadRendererEntries (which may mount
  // JsComponents that immediately call ctx.data.get).
  private ensureBootGatesAndStores(): void {
    for (const entry of this.installedPlugins) {
      this.registerInstalledPlugin(entry);
    }
  }

  // Makes one plugin addressable from the renderer: descriptor in
  // installedPlugins, phase, gate, data store. Shared by boot (every
  // snapshot entry) and the post-boot load path (a single id pushed by
  // main), so it must be idempotent for ids already set up.
  private registerInstalledPlugin(entry: InstalledPluginEntry): void {
    const index = this.installedPlugins.findIndex(
      (p) => p.pluginId === entry.pluginId
    );
    if (index === -1) {
      this.installedPlugins = [...this.installedPlugins, entry];
    } else if (this.installedPlugins[index] !== entry) {
      // A reload carries a fresh descriptor (the renderer bundle path can
      // change), so replace rather than keep. Identity-checked first: boot
      // replays the entries already in the array, and rebuilding it once
      // per plugin there would be pointless copying.
      const next = [...this.installedPlugins];
      next[index] = entry;
      this.installedPlugins = next;
    }
    // Phase: every installed plugin starts as "loaded" (dormant but
    // addressable). Plugins already promoted to "active" by the
    // snapshot hydration keep their phase — only fill in missing ones.
    if (!this.phases[entry.pluginId]) {
      this.phases[entry.pluginId] = "loaded";
    }
    // Gate and store are ensured independently. Gate presence must
    // never be used as a proxy for store presence — they are created
    // in different code paths (PLUGIN_ACCESS_ANNOUNCE builds a gate
    // but not a store; PLUGIN_ACTIVATED builds both) and can
    // legitimately diverge.
    if (!this.pluginGates[entry.pluginId]) {
      this.pluginGates[entry.pluginId] = makeLoggingGate(
        entry.pluginId,
        entry.access
      );
    }
    this.ensurePluginStore(entry.pluginId);
  }

  // Re-points a stored descriptor at the grants main just announced. Called
  // from both announcement branches, synchronously, because
  // restoreBootGateAndStore rebuilds the dormant gate and store from the
  // descriptor: a descriptor left on the previous manifest's grants would hand
  // a reloaded plugin its old access back at the next deactivation.
  // No-op for an id with no descriptor — the load path records one, from
  // lastSeenAccess.
  private syncDescriptorAccess(
    pluginId: string,
    access: readonly string[]
  ): void {
    const index = this.installedPlugins.findIndex(
      (p) => p.pluginId === pluginId
    );
    if (index === -1) return;
    const descriptor = this.installedPlugins[index];
    if (sameAccess(descriptor.access, access)) return;
    // Copied, not aliased: the announcement payload crossed IPC and the
    // descriptor outlives the activation cycle that carried it.
    const next = [...this.installedPlugins];
    next[index] = { ...descriptor, access: [...access] };
    this.installedPlugins = next;
  }

  // Drops everything registerInstalledPlugin created for a plugin. Must run
  // AFTER teardownPlugin settles: teardownPlugin ends by calling
  // restoreBootGateAndStore, which mints a replacement gate and store for the
  // dormant state — this removes those too, for an id that is going away.
  private removeInstalledPlugin(pluginId: string): void {
    this.disposePluginStore(pluginId);
    delete this.pluginGates[pluginId];
    delete this.phases[pluginId];
    delete this.lastSeenAccess[pluginId];
    this.installedPlugins = this.installedPlugins.filter(
      (p) => p.pluginId !== pluginId
    );
  }

  // Rebuilds a manifest-derived gate and fresh data store for a single
  // plugin after deactivation. The plugin returns to dormant (loaded) on
  // the main side and must remain addressable so a later ctx.data.get()
  // from a still-mounted JsComponent can wake it again.
  private restoreBootGateAndStore(pluginId: string): void {
    const installed = this.installedPlugins.find(
      (p) => p.pluginId === pluginId
    );
    if (!installed) return;
    this.pluginGates[pluginId] = makeLoggingGate(pluginId, installed.access);
    // disposePluginStore already deleted the old store, so ensurePluginStore
    // creates a fresh one. The new store's gate accessor will resolve the
    // manifest-derived gate just assigned above.
    this.ensurePluginStore(pluginId);
  }

  // Ensures a per-plugin data store exists for the given plugin. Idempotent:
  // if one already exists, this is a no-op. The store closes over a gate
  // ACCESSOR (not a captured value), so it automatically picks up gate
  // upgrades (manifest → announced → activated) without recreation.
  //
  // The store must be stable across the dormant→active transition: an
  // in-flight getAsync() issued while dormant is what CAUSES the activation
  // (data-get wakes the plugin). Replacing the store mid-flight would
  // dispose the pending get — the very request that triggered the wake —
  // and resolve it as NOT_EXPOSED.
  private ensurePluginStore(pluginId: string): void {
    if (this.perPluginStores[pluginId]) {
      return;
    }
    const ipc = this.deps.ipcRenderer;
    const store = createPerPluginDataStore({
      callerPluginId: pluginId,
      getGate: () => this.pluginGates[pluginId] ?? null,
      registry: this.dataRegistry,
      sendChannelMessage(message) {
        ipc.send(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, { pluginId, message });
      },
    });
    this.perPluginStores[pluginId] = store;
    registerPluginDataStore(pluginId, store);
  }

  private disposePluginStore(pluginId: string): void {
    const store = this.perPluginStores[pluginId];
    if (store) {
      unregisterPluginDataStore(pluginId);
      store.dispose();
      delete this.perPluginStores[pluginId];
    }
  }

  // Terminates a reverse data subscription: disposes the registry
  // subscription, drops the bookkeeping entry, and signals main so the
  // mirror can fire onEnd and stop serving the last value.
  // Idempotent by deletion-first — both the registry end signal and
  // owner deactivation route through here.
  private endReverseSub(subId: string, reason: string): void {
    const entry = this.reverseDataSubs[subId];
    if (!entry) return;
    delete this.reverseDataSubs[subId];
    entry.dispose();
    this.deps.ipcRenderer.send(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, {
      pluginId: entry.callerId,
      message: { kind: "rdata-sub-end" as const, subId, reason },
    });
  }

  // Sweeps all reverse data subscriptions owned by a deactivating plugin.
  // Must run AFTER dataRegistry.disposePlugin — see the call-site comment.
  private sweepReverseSubsForPlugin(pluginId: string): void {
    const reason = `[${pluginId}] plugin deactivated — data source removed`;
    for (const subId of Object.keys(this.reverseDataSubs)) {
      if (this.reverseDataSubs[subId].targetPluginId === pluginId) {
        this.endReverseSub(subId, reason);
      }
    }
  }

  // Handles reverse-direction data messages from main. Main-side plugins
  // subscribe to renderer-owned data keys via rdata-subscribe; the renderer
  // subscribes to its local registry and pushes values back via
  // rdata-sub-next on PLUGIN_MESSAGE_TO_MAIN. The callerId is the real
  // subscribing plugin id echoed back so the main-side mirror can validate
  // ownership.
  private handleReverseDataMessage(
    callerId: string,
    msg: PluginChannelMessage
  ): void {
    const ipc = this.deps.ipcRenderer;

    // Echo the caller's plugin id back so the main-side inbound gate
    // validates the reply sender's phase/liveness, and the mirror's
    // ownership check confirms the subId/callId belongs to this caller.
    function sendToMain(message: PluginChannelMessage): void {
      ipc.send(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, {
        pluginId: callerId,
        message,
      });
    }

    if (msg.kind === "rdata-subscribe") {
      const { subId, key } = msg as { subId: string; key: string };
      if (typeof subId !== "string" || typeof key !== "string") return;

      const r = resolveDataKey({
        callerId,
        key,
        op: "on",
        // Reverse verbs only ever carry plugin: keys. A non-plugin key is
        // malformed here, so classify it as "host" and reject it below —
        // matching the old parsePluginKey(...) === null early return.
        isHostKey: (k) => !isPluginKey(k),
        // Authorization already happened main-side in buildDataNamespace.route()
        // before the mirror sent rdata-subscribe. The renderer does not re-gate
        // a request it did not originate.
        checkGrant: () => true,
        isLocallyExposed: (owner, localKey) =>
          this.dataRegistry.get(owner, localKey).exposed,
      });
      if (r.kind === "host" || r.kind === "invalid" || !r.owner) return;

      // A repeated rdata-subscribe for a subId we already serve is main's
      // redrive, not a second subscription: the mirror re-sends each live
      // mirror's existing subId whenever a renderer acks readiness. One subId
      // owns at most one registry subscription, so the previous one is
      // disposed first; otherwise each value change would send one
      // rdata-sub-next per redrive.
      const previous = this.reverseDataSubs[subId];
      if (previous) {
        delete this.reverseDataSubs[subId];
        previous.dispose();
      }

      // Subscribe to the renderer data registry. The registry delivers
      // replay-1 synchronously if the key is already exposed.
      const disposable = this.dataRegistry.on(
        r.owner,
        r.localKey,
        (value: unknown) => {
          sendToMain({ kind: "rdata-sub-next", subId, value });
        }
      );

      // Record the entry BEFORE registering onEnd: endReverseSub is keyed
      // off reverseDataSubs and no-ops when the entry is missing, so the
      // bookkeeping must exist before anything can fire the end signal.
      this.reverseDataSubs[subId] = {
        dispose: disposable.dispose,
        targetPluginId: r.owner,
        callerId,
      };

      // The registry's end signal is what finally gives rdata-sub-end a
      // production sender, and mainDataMirror.handleSubEnd its caller.
      disposable.onEnd((reason: string) => {
        this.endReverseSub(subId, reason);
      });
    } else if (msg.kind === "rdata-unsubscribe") {
      // Main asked to unsubscribe — dispose locally without sending
      // rdata-sub-end back (main already knows; echoing would be wrong).
      const { subId } = msg as { subId: string };
      if (typeof subId !== "string") return;
      const entry = this.reverseDataSubs[subId];
      if (entry) {
        entry.dispose();
        delete this.reverseDataSubs[subId];
      }
    } else if (msg.kind === "rdata-get") {
      const { callId, key } = msg as { callId: string; key: string };
      if (typeof callId !== "string" || typeof key !== "string") return;

      const r = resolveDataKey({
        callerId,
        key,
        op: "get",
        isHostKey: (k) => !isPluginKey(k),
        checkGrant: () => true,
        isLocallyExposed: (owner, localKey) =>
          this.dataRegistry.get(owner, localKey).exposed,
      });
      if (r.kind === "host" || r.kind === "invalid" || !r.owner) {
        sendToMain({
          kind: "rdata-get-reply",
          callId,
          value: undefined,
          exposed: false,
        });
        return;
      }

      const result = this.dataRegistry.get(r.owner, r.localKey);
      sendToMain({
        kind: "rdata-get-reply",
        callId,
        value: result.value,
        exposed: result.exposed,
      });
    }
  }

  // Test-only — drains handoff timers + warn dedup between tests.
  __resetPluginPortMiddlewareForTests(): void {
    for (const id of Object.keys(this.handoffTimers)) {
      this.clearHandoffTimer(id);
    }
    for (const id of Object.keys(this.fallbackWarned)) {
      delete this.fallbackWarned[id];
    }
  }

  // Pass-through — contributions are hydrated from the initial snapshot and
  // cleaned up via the PLUGIN_DEACTIVATED extraReducer in the slice.
  contributionsMiddleware: Middleware = (_storeApi) => (next) => (action) =>
    next(action);

  // -- host event bridge subsystem ----------------------------------------

  // Binding context threaded across all domain event bindings.
  private bindingCtx: EventBindingContext = { lastRepoPath: undefined };

  eventBridgeMiddleware: Middleware =
    (storeApi) => (next) => (action: unknown) => {
      const result = next(action);

      for (const domain of rendererDomains) {
        const events = domain.events;
        if (!events) continue;
        const merged: Partial<EventBindingContext> = {};
        for (const key of Object.keys(events)) {
          if (key.startsWith("$")) continue;
          const binding = (events as Record<string, unknown>)[key];
          if (
            !binding ||
            typeof binding !== "object" ||
            (binding as { $kind?: string }).$kind !== "binding"
          ) {
            continue;
          }
          const b = binding as RendererEventBinding<unknown>;
          const out = b.handle(
            action as never,
            this.bindingCtx,
            storeApi.getState
          );
          for (const payload of out.payloads) {
            emitHostEvent(key, payload);
          }
          if (out.nextContext) {
            Object.assign(merged, out.nextContext);
          }
        }
        // Merge all nextContext updates after processing every binding for
        // this domain (last-write-wins within the domain).
        if (Object.keys(merged).length > 0) {
          Object.assign(this.bindingCtx, merged);
        }
      }

      return result;
    };

  // -- host command handlers subsystem ------------------------------------

  startHostCommandHandlers(): void {
    if (this.hostCommandHandlersAttached) return;
    this.hostCommandHandlersAttached = true;

    // Streaming host-command invoke: runs the renderer-domain command and
    // emits call-next / call-error / call-complete frames back to main.
    this.deps.ipcRenderer.on(ipcEvent.HOST_COMMAND_STREAM_INVOKE, ((
      payload: unknown
    ) => {
      const env = payload as HostCommandStreamInvokeEnvelope;
      this.handleHostCommandStreamInvoke(env);
    }) as (...args: unknown[]) => void);

    // Streaming cancel: main requests abort of an in-flight stream.
    this.deps.ipcRenderer.on(ipcEvent.HOST_COMMAND_STREAM_CANCEL, ((
      payload: unknown
    ) => {
      const frame = payload as { callId?: string } | null;
      if (!frame || typeof frame.callId !== "string") return;
      const cancel = this.streamingCancellers[frame.callId];
      if (cancel) {
        cancel();
        delete this.streamingCancellers[frame.callId];
      }
    }) as (...args: unknown[]) => void);
  }

  __resetHostCommandHandlersForTests(): void {
    this.hostCommandHandlersAttached = false;
    for (const callId of Object.keys(this.streamingCancellers)) {
      this.streamingCancellers[callId]();
      delete this.streamingCancellers[callId];
    }
  }

  private handleHostCommandStreamInvoke(
    env: HostCommandStreamInvokeEnvelope
  ): void {
    const { callId, name, args } = env;

    if (!this.store) {
      this.sendStreamFrame({
        callId,
        kind: "call-error",
        error: `store not bound when handling streaming command "${name}"`,
      });
      return;
    }

    // Use runRendererCommand which handles both Promise and AsyncIterable
    // returns, delivering items via callbacks.
    const handle = runRendererCommand(
      {
        store: this.store,
        pluginId: env.callerPluginId ?? "",
      },
      name,
      args,
      {
        next: (value) => {
          this.sendStreamFrame({ callId, kind: "call-next", value });
        },
        error: (err) => {
          delete this.streamingCancellers[callId];
          this.sendStreamFrame({
            callId,
            kind: "call-error",
            error: messageOf(err),
          });
        },
        complete: () => {
          delete this.streamingCancellers[callId];
          this.sendStreamFrame({ callId, kind: "call-complete" });
        },
      }
    );

    this.streamingCancellers[callId] = handle.cancel;
  }

  private sendStreamFrame(payload: {
    callId: string;
    kind: string;
    value?: unknown;
    error?: string;
  }): void {
    this.deps.ipcRenderer.send(ipcEvent.HOST_COMMAND_STREAM_FRAME, payload);
  }

  // -- store handlers subsystem -------------------------------------------

  startStoreHandlers(): void {
    if (this.storeHandlersAttached) return;
    this.storeHandlersAttached = true;

    this.deps.ipcRenderer.on(ipcEvent.PLUGIN_STORE_INVOKE, ((
      payload: unknown
    ) => {
      void this.handleStoreInvoke(payload);
    }) as (...args: unknown[]) => void);

    // Signal main that our INVOKE listener is live so it can re-drive any
    // subscribe requests dropped during eager main-side plugin activation
    // (which runs before this listener exists).
    this.deps.ipcRenderer.send(ipcEvent.PLUGIN_STORE_RENDERER_READY);
  }

  private async handleStoreInvoke(payload: unknown): Promise<void> {
    if (!payload || typeof payload !== "object") return;
    const env = payload as {
      id?: unknown;
      op?: unknown;
      pluginId?: unknown;
      label?: unknown;
      subscriptionId?: unknown;
      args?: unknown;
    };
    if (typeof env.id !== "number") return;
    if (typeof env.op !== "string") return;
    if (typeof env.pluginId !== "string" || env.pluginId.length === 0) return;

    const { id, op } = env;

    try {
      if (op === "get") {
        if (typeof env.label !== "string") {
          this.sendStoreReply({
            id,
            error: "store.get: label must be a string",
          });
          return;
        }
        const accessDenial = this.checkStoreAccess(
          env.pluginId as string,
          env.label
        );
        if (accessDenial) {
          this.sendStoreReply({ id, error: accessDenial });
          return;
        }
        const registry = getStoreLabelRegistry();
        const value = await registry.get(env.label, env.args);
        this.sendStoreReply({ id, result: value });
      } else if (op === "subscribe") {
        if (typeof env.label !== "string") {
          this.sendStoreReply({
            id,
            error: "store.on: label must be a string",
          });
          return;
        }
        const accessDenial = this.checkStoreAccess(
          env.pluginId as string,
          env.label
        );
        if (accessDenial) {
          this.sendStoreReply({ id, error: accessDenial });
          return;
        }
        if (typeof env.subscriptionId !== "string") {
          this.sendStoreReply({
            id,
            error: "store.on: subscriptionId must be a string",
          });
          return;
        }
        const subId = env.subscriptionId;
        // Idempotent: a re-driven subscribe (see PLUGIN_STORE_RENDERER_READY)
        // may arrive for a subId that already landed — dispose the prior one
        // so we don't leak a duplicate registry subscription.
        this.storeSubscriptions[subId]?.dispose();
        const registry = getStoreLabelRegistry();
        // Pass args through for parameterized subscriptions.
        const emitCb = (value: unknown) => {
          this.deps.ipcRenderer.send(ipcEvent.PLUGIN_STORE_EMIT, {
            subscriptionId: subId,
            value,
          });
        };
        const disposable =
          env.args !== undefined
            ? registry.on(env.label, env.args, emitCb)
            : registry.on(env.label, emitCb);
        this.storeSubscriptions[subId] = disposable;
        // Ack so the main-side pending map settles.
        this.sendStoreReply({ id, result: subId });
      } else if (op === "unsubscribe") {
        if (typeof env.subscriptionId !== "string") return;
        const sub = this.storeSubscriptions[env.subscriptionId];
        if (sub) {
          sub.dispose();
          delete this.storeSubscriptions[env.subscriptionId];
        }
        this.sendStoreReply({ id, result: true });
      } else {
        this.sendStoreReply({ id, error: `store: unknown op "${op}"` });
      }
    } catch (err) {
      this.sendStoreReply({ id, error: messageOf(err) });
    }
  }

  // Authoritative per-label access gate for main-side store requests.
  // Returns an error message string on denial, or null if allowed.
  //
  // Liveness comes from the phase map, NOT from gate presence: gates are
  // now minted at boot for every installed plugin so a dormant plugin
  // stays wakeable, so `!gate` no longer means "inactive". A plugin may
  // pull renderer store data only while activating (inside activate()) or
  // active — the admitted set is defined by `mayAccessStore` in
  // pluginLifecycle.ts. Dormant ("loaded"), "deactivating", "dead", and
  // unknown phases are refused, preserving the inbound-blocking property
  // that protects during teardown.
  //
  // Authorization resolves the gate from the pluginGates map — never from
  // the envelope — so an inflated envelope cannot escalate.
  private checkStoreAccess(pluginId: string, label: string): string | null {
    const phase = this.phases[pluginId];
    if (!mayAccessStore(phase)) {
      console.warn(
        `[plugins] store denial: pluginId=${pluginId} is not an active plugin (phase=${phase ?? "none"})`
      );
      return `Plugin ${pluginId} is not active — data "${label}" denied`;
    }
    const gate = this.pluginGates[pluginId];
    if (!gate) {
      return `Plugin ${pluginId} is not active — data "${label}" denied`;
    }
    try {
      gate.check("data", label);
    } catch (err) {
      return (err as Error).message;
    }
    return null;
  }

  private sendStoreReply(payload: {
    id: number;
    result?: unknown;
    error?: string;
  }): void {
    this.deps.ipcRenderer.send(ipcEvent.PLUGIN_STORE_REPLY, payload);
  }

  // -- snapshot subsystem -------------------------------------------------

  async hydrateSnapshot(): Promise<void> {
    if (!this.store) return;
    const store = this.store;
    try {
      const snapshot = (await this.deps.ipcRenderer.invoke(
        ipcEvent.PLUGIN_GET_INITIAL_STATE
      )) as
        | {
            activePlugins: PluginActivatedPayload[];
            // Plugins currently in activatePlugin() — gate exists but
            // not yet active. The renderer must build the gate and ack so
            // the plugin's activate()-time data.get() doesn't timeout.
            announcedPlugins?: PluginAccessAnnouncePayload[];
            pluginPaths: Record<string, string>;
            installedPlugins?: InstalledPluginEntry[];
          }
        | undefined;
      if (!snapshot) return;

      if (snapshot.installedPlugins) {
        this.installedPlugins = snapshot.installedPlugins;
      }

      if (snapshot.pluginPaths) {
        // Copied rather than aliased: the IPC deserializer hands back an
        // ordinary object, so adopting it directly would reintroduce the
        // prototype this field is declared null-prototype to avoid.
        this.snapshotPluginPaths = Object.assign(
          Object.create(null),
          snapshot.pluginPaths
        );
        setPluginPaths(snapshot.pluginPaths);
      }

      // Process announced (activating-but-not-active) plugins first: the
      // gate must exist before any active plugin's bridge tries to use it.
      // Gate construction is idempotent/replace-safe, so ordering relative
      // to activePlugins is harmless if a plugin transitions between the
      // snapshot fetch and dispatch.
      if (snapshot.announcedPlugins) {
        for (const announced of snapshot.announcedPlugins) {
          store.dispatch({
            type: PLUGIN_ACCESS_ANNOUNCE_ACTION,
            payload: announced,
          });
        }
      }

      for (const active of snapshot.activePlugins) {
        store.dispatch({ type: PLUGIN_ACTIVATED_ACTION, payload: active });
      }
    } catch (err: unknown) {
      console.warn(
        "[plugins] startup snapshot failed:",
        err instanceof Error ? err.message : err
      );
    }
  }

  // Test-only accessor.
  isStarted(): boolean {
    return this.started;
  }
}

// -- helpers ------------------------------------------------------------

function emitHostEvent(type: string, payload: unknown): void {
  // Drop silently if window.api is missing (renderer mounted outside Electron).
  const api =
    typeof window !== "undefined"
      ? (
          window as unknown as {
            api?: { emitHostEvent?: (type: string, payload: unknown) => void };
          }
        ).api
      : undefined;
  api?.emitHostEvent?.(type, payload);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Grant lists are short, flat and order-stable (manifest order), so an
// element-wise walk is the whole comparison.
function sameAccess(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((grant, i) => grant === b[i]);
}

// -- renderer activation context ----------------------------------------

// Use the bridge's log transport so activate()-time logging routes
// through the per-plugin bridge (with fireAndForget semantics) rather
// than the direct IPC path used by reg.log during early register().
// When bridge is null, fall back to console with a plugin prefix —
// at the deactivate site the bridge is unregistered before deactivate()
// runs, and although it is non-null on every normal path, a teardown
// logger must never be the thing that throws during teardown.
function buildBridgeLog(
  bridge: PluginBridge | null,
  pluginId: string
): PluginLog {
  if (bridge) {
    return {
      info: (...args: unknown[]) => bridge.log("info", args),
      warn: (...args: unknown[]) => bridge.log("warn", args),
      error: (...args: unknown[]) => bridge.log("error", args),
      debug: (...args: unknown[]) => bridge.log("debug", args),
    };
  }
  const tag = `[plugin:${pluginId}]`;
  return {
    info: (...args: unknown[]) => console.info(tag, ...args),
    warn: (...args: unknown[]) => console.warn(tag, ...args),
    error: (...args: unknown[]) => console.error(tag, ...args),
    debug: (...args: unknown[]) => console.debug(tag, ...args),
  };
}

// Mirrors main-side buildDataNamespace (pluginLoader.ts). Routes all key
// resolution through the shared resolveDataKey so no consumer
// decides local-vs-remote on its own.
function buildRendererDataNamespace<C extends PluginContract>(
  pluginId: string,
  bridge: PluginBridge,
  dataRegistry: PluginDataRegistry,
  getGate: () => AccessGate | null,
  store: PerPluginDataStore | null,
  onHandleCreated?: (key: string, handle: DataHandle<unknown>) => void
): RendererDataNamespace<C> {
  function route(key: string, op: "get" | "on") {
    return resolveDataKey({
      callerId: pluginId,
      key,
      op,
      isHostKey: isHostDataKey,
      checkGrant(fullKey) {
        const gate = getGate();
        if (!gate) return false;
        try {
          gate.check("data", fullKey);
          return true;
        } catch {
          return false;
        }
      },
      isLocallyExposed: (owner, localKey) =>
        dataRegistry.get(owner, localKey).exposed,
    });
  }

  // Unverifiable, so cast rather than checked: the registry and store hold
  // untyped values, get resolves undefined on denied/unexposed paths where
  // the SDK promises the value type, and on returns a plain Disposable on
  // the host and denied paths where own-key on promises DataSubscription.
  return {
    expose(key: string, initial: unknown) {
      const handle = dataRegistry.expose(pluginId, key, initial);
      onHandleCreated?.(key, handle);
      return handle;
    },

    get(key: string, args?: unknown): Promise<unknown> {
      const r = route(key, "get");

      // Host-key denial is an authoring error, not a legitimate absence
      // (stated only over foreign plugin keys).
      if (r.kind === "host") {
        return bridge.data.get(key as never, args);
      }
      if (r.kind === "invalid" || !r.granted) {
        return Promise.resolve(undefined);
      }
      if (r.process === "local") {
        const result = dataRegistry.get(r.owner!, r.localKey);
        return Promise.resolve(result.exposed ? result.value : undefined);
      }
      // "remote" / "unknown" — cross-process with wake via the store
      if (store) {
        return store
          .getAsync(r.owner!, r.localKey)
          .then((result) => (result.exposed ? result.value : undefined));
      }
      return Promise.resolve(undefined);
    },

    on(
      key: string,
      cbOrArgs: ((value: unknown) => void) | unknown,
      cbParam?: (value: unknown) => void
    ) {
      const r = route(key, "on");

      // Disambiguate overloads: on(key, cb) vs on(key, args, cb).
      const cb =
        typeof cbOrArgs === "function"
          ? (cbOrArgs as (v: unknown) => void)
          : cbParam;

      if (typeof cb !== "function") {
        throw new TypeError(
          `data.on(): callback for key "${key}" must be a function, received ${typeof cb}`
        );
      }

      if (r.kind === "host") {
        return bridge.data.on(
          key as never,
          cbOrArgs as never,
          cbParam as never
        );
      }
      if (r.kind === "invalid" || !r.granted) {
        return {
          dispose() {
            /* no-op: denied key */
          },
        };
      }

      // Delegate to the store's dual-parking subscribe. The store handles
      // local registry + channel mirror; we read the value on each change.
      if (store) {
        const unsub = store.subscribe(r.owner!, r.localKey, () => {
          const result = store.get(r.owner!, r.localKey);
          cb(result.value);
        });
        // Deliver current value immediately (replay-1).
        const current = store.get(r.owner!, r.localKey);
        cb(current.value);
        let subDisposed = false;
        // Tracks the end-handler registration so dispose() can deregister
        // handlers that were registered after the subscription was created.
        let endDisposable: Disposable | null = null;
        return {
          dispose() {
            if (subDisposed) return;
            subDisposed = true;
            endDisposable?.dispose();
            unsub();
          },
          onEnd(handler: (reason: string) => void) {
            // eslint-disable-next-line @typescript-eslint/no-empty-function
            if (subDisposed) return { dispose() {} };
            endDisposable = store.onKeyEnd(r.owner!, r.localKey, handler);
            return {
              dispose() {
                endDisposable?.dispose();
                endDisposable = null;
              },
            };
          },
        };
      }

      // Fallback: no store — registry-only (should not happen for installed plugins)
      return dataRegistry.on(r.owner!, r.localKey, cb);
    },
  } as RendererDataNamespace<C>;
}

function buildRendererActivationContext(
  pluginId: string,
  version: string,
  source: PluginSource,
  bridge: PluginBridge,
  dataRegistry: PluginDataRegistry,
  getGate: () => AccessGate | null,
  pluginStore: PerPluginDataStore | null,
  onHandleCreated?: (key: string, handle: DataHandle<unknown>) => void
): RendererActivationContext<never> {
  const data = buildRendererDataNamespace<never>(
    pluginId,
    bridge,
    dataRegistry,
    getGate,
    pluginStore,
    onHandleCreated
  );

  const log = buildBridgeLog(bridge, pluginId);

  return {
    pluginId,
    pluginVersion: version,
    source,
    log,
    data,
    commands: bridge.commands,
    events: bridge.events,
  };
}

// -- singleton accessor -------------------------------------------------

let activeRuntime: RendererPluginRuntime | null = null;

// Lazy singleton. Constructs the production runtime (bound to
// window.electron.ipcRenderer) on first call.
export function getRendererPluginRuntime(): RendererPluginRuntime {
  if (!activeRuntime) {
    const electronWindow = window as unknown as {
      electron?: { ipcRenderer?: RendererIpcBridge };
    };
    const ipcRenderer = electronWindow.electron?.ipcRenderer;
    if (!ipcRenderer) {
      throw new Error(
        "RendererPluginRuntime: window.electron.ipcRenderer is not available"
      );
    }
    activeRuntime = new RendererPluginRuntime({ ipcRenderer });
  }
  return activeRuntime;
}

// Test-only — wipes the lazy singleton between test runs.
export function __resetRendererPluginRuntimeForTests(): void {
  activeRuntime = null;
}

// Test-only — returns the active runtime without lazy construction.
export function __peekActiveRendererPluginRuntimeForTests(): RendererPluginRuntime | null {
  return activeRuntime;
}

// Re-export for legacy callsites.
export type { Store };
