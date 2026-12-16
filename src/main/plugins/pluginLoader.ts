// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, realpathSync } from "fs";
import Module from "module";
import path from "path";

import { isPluginMainEntry } from "@lore-vcs/desktop-plugins-sdk";
import { resolveDataKey } from "@shared/plugins/resolveDataKey";
import log from "electron-log";

import { createBridge, type PluginBridge } from "./bridge";
import {
  assertOwnPluginDataDir,
  resolvePluginDataPath,
} from "./pluginDataPath";
import {
  isPathInside,
  isRealPathInside,
} from "../utils/resolveInsideDirectory";

import type { DataTransport } from "./bridge/dataNamespace";
import type { EventDispatcher } from "./eventDispatcher";
import type { MainDataMirror } from "./mainDataMirror";
import type { PluginChannelHandle } from "./pluginChannel";
import type { PluginDataRegistry } from "./pluginDataRegistry";
import type {
  MainActivationContext,
  MainDataNamespace,
  PluginContract,
  PluginLog,
  PluginManifest,
  PluginSource,
  PluginMainEntry,
} from "@lore-vcs/desktop-plugins-sdk";
import type { AccessGate } from "@shared/plugins/accessGate";

// Phase A errors — activate() never ran, so "activate-failed" is impossible.
export type RegisterError =
  | { kind: "require-failed"; message: string; stack?: string }
  | { kind: "invalid-module"; message: string }
  | { kind: "register-failed"; message: string; stack?: string };

// Phase B errors — the module is already loaded, so only activate can fail.
export type ActivateError = {
  kind: "activate-failed";
  message: string;
  stack?: string;
};

// Handed back when deactivate() overran its timeout and is still running. The
// bridge dispose (and cache bust) wait for it to settle; dispose() forces them
// early and is idempotent. `settled` never rejects.
export interface LateCleanup {
  settled: Promise<void>;
  dispose(): void;
}

export interface LoadedPlugin {
  manifest: PluginManifest;
  pluginPath: string;
  source: PluginSource;
  bridge: PluginBridge;
  entryShape: "main-entry";
  // True when the plugin called registrar.activateEagerly() during register().
  eagerActivation: boolean;
  // Direct reference to the entry's deactivate(). Replaces the shim
  // that wrapped PluginMainEntry as PluginModule.
  deactivate: () => void | Promise<void>;
}

// Phase A output: everything needed to run Phase B without re-requiring the
// module. The bridge is already constructed (with a lazy gate accessor).
export interface RegisteredPlugin {
  manifest: PluginManifest;
  pluginPath: string;
  source: PluginSource;
  bridge: PluginBridge;
  entryShape: "main-entry";
  eagerActivation: boolean;
  // Phase B calls this before activate() to wire the channel into the
  // bridge's lazy getChannel slot. No-op when Phase A was constructed
  // without a createChannelForPlugin factory.
  setChannel: (channel: PluginChannelHandle | undefined) => void;
  _resolved: { shape: "main-entry"; entry: PluginMainEntry<never> };
  // Retained from Phase A so Phase B can thread it into buildDataNamespace
  // for plugin-key gate checks.
  _getGate: () => AccessGate | null;
}

export type RegisterResult =
  | { ok: true; plugin: RegisteredPlugin }
  | { ok: false; error: RegisterError };

export type ActivateResult =
  | { ok: true; plugin: LoadedPlugin }
  | { ok: false; error: ActivateError; lateCleanup?: LateCleanup };

// In the packaged app, bundled plugins live outside the host's node_modules
// tree, so require('@lore-vcs/desktop-plugins-sdk') from a plugin wouldn't resolve. Install
// a process-wide hook redirecting that request to the host-resolved path.
let sdkResolverInstalled = false;
let sdkResolvedPath: string | null = null;

export function installSdkResolver(): void {
  if (sdkResolverInstalled) return;
  sdkResolverInstalled = true;

  // Pins the SDK location for the lifetime of the process.
  sdkResolvedPath = require.resolve("@lore-vcs/desktop-plugins-sdk");
  log.info(`[plugins] SDK resolved at ${sdkResolvedPath}`);

  const moduleWithPrivates = Module as unknown as {
    _resolveFilename: (
      request: string,
      parent: unknown,
      ...rest: unknown[]
    ) => string;
  };
  const originalResolveFilename = moduleWithPrivates._resolveFilename;
  moduleWithPrivates._resolveFilename = function patched(
    request: string,
    parent: unknown,
    ...rest: unknown[]
  ): string {
    if (request === "@lore-vcs/desktop-plugins-sdk" && sdkResolvedPath) {
      return sdkResolvedPath;
    }
    return originalResolveFilename.call(this, request, parent, ...rest);
  };
}

// Two layers, both before require(): lexical containment, because
// path.resolve() does not enforce it, then containment of the file require
// will actually read. The second is judged on require.resolve's answer rather
// than the manifest path: an extensionless entry ("dist/main") loads
// dist/main.js, and an intermediate symlink ("dist" -> elsewhere) leaves the
// manifest path lexically inside while the module itself is not. On escape,
// `outside` names the path that left the folder: the lexical one when that is
// what escaped, else the real target, since the lexical path is inside and
// would contradict the error. A missing entry throws out of require.resolve
// exactly as it used to throw out of require.
function resolveContainedMain(
  pluginPath: string,
  mainFile: string
): { ok: true; file: string } | { ok: false; outside: string } {
  if (!isPathInside(path.resolve(pluginPath), mainFile)) {
    return { ok: false, outside: mainFile };
  }
  const resolved = require.resolve(mainFile);
  if (isRealPathInside(pluginPath, resolved)) {
    return { ok: true, file: resolved };
  }
  return { ok: false, outside: realpathOrSelf(resolved) };
}

// Only for the error message; the containment verdict is already made.
function realpathOrSelf(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return target;
  }
}

// ---------------------------------------------------------------------------
// Phase A: require() the module and run register().
//
// Creates the bridge with a lazy gate accessor, require()s the plugin, and
// if the module is a new-shape entry (isPluginMainEntry), runs register()
// to capture eagerActivation. Does NOT call activate().
//
// The bridge is passed to the plugin via ctx (new shape) — no global
// seeding. Each plugin gets its own bridge instance at construction.
// ---------------------------------------------------------------------------
export function loadAndRegisterPlugin(params: {
  manifest: PluginManifest;
  pluginPath: string;
  source: PluginSource;
  dispatcher: EventDispatcher;
  getGate: () => AccessGate | null;
  createDataForPlugin?: (pluginId: string, gate: AccessGate) => DataTransport;
  createChannelForPlugin?: (pluginId: string) => PluginChannelHandle;
}): RegisterResult {
  const {
    manifest,
    pluginPath,
    source,
    dispatcher,
    getGate,
    createDataForPlugin,
    createChannelForPlugin,
  } = params;

  installSdkResolver();

  // Channel allocation is deferred to Phase B so a plugin that never
  // activates never allocates a PluginChannelHandle. The mutable slot is
  // written by activatePlugin (Phase B) before calling activate(); the
  // bridge resolves it lazily at call time via getChannel.
  let channelSlot: PluginChannelHandle | undefined;

  const bridge = createBridge({
    pluginId: manifest.id,
    getGate,
    dispatcher,
    createDataForPlugin,
    getChannel: createChannelForPlugin ? () => channelSlot : undefined,
  });

  let pluginModule: { default?: unknown };
  try {
    const mainFile = path.resolve(pluginPath, manifest.main);
    const contained = resolveContainedMain(pluginPath, mainFile);
    if (!contained.ok) {
      bridge.dispose();
      return {
        ok: false,
        error: {
          kind: "require-failed",
          message: `plugin.main resolved outside plugin directory: ${contained.outside}`,
        },
      };
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    pluginModule = require(contained.file) as { default?: unknown };
  } catch (e) {
    bridge.dispose();
    const { message, stack } = describeThrown(e);
    return {
      ok: false,
      error: { kind: "require-failed", message, stack },
    };
  }

  // Brand guard, not duck-typing: a plugin could coincidentally export an
  // object with register/activate/deactivate keys. The brand is a
  // non-enumerable symbol set by definePluginMain(), so only intentional
  // new-shape entries match.
  if (!isPluginMainEntry(pluginModule.default)) {
    bridge.dispose();
    // `module.exports = definePluginMain(...)` is a deliberate rejection, not
    // an oversight: only the default export is read. Say so rather than leave
    // the author to guess why a branded entry was refused.
    const hint = isPluginMainEntry(pluginModule)
      ? " — found it on module.exports; use `export default` (or `module.exports.default =`)"
      : "";
    return {
      ok: false,
      error: {
        kind: "invalid-module",
        message: `plugin module must default-export a definePluginMain() entry${hint}`,
      },
    };
  }

  return registerNewShape(
    pluginModule.default,
    manifest,
    pluginPath,
    source,
    bridge,
    getGate,
    (ch) => {
      channelSlot = ch;
    }
  );
}

// ---------------------------------------------------------------------------
// Phase B: build the activation context and call activate().
//
// Takes the Phase A record and produces the LoadedPlugin that
// MainPluginRuntime stores in `active`. Channel creation is deferred to this
// phase so a plugin that never activates never allocates a channel.
//
// Not serialised: each plugin receives its own bridge via ctx. Re-entrant
// activation of one id and activation cycles are MainPluginRuntime's to
// handle — it dedupes per id and refuses a wake that would close a cycle.
// ---------------------------------------------------------------------------
export async function activatePlugin(params: {
  registered: RegisteredPlugin;
  // Root of every plugin's data directory, injected so the loader never
  // reaches for Electron's app paths (and unit tests need no app).
  pluginDataRoot: string;
  createChannelForPlugin?: (pluginId: string) => PluginChannelHandle;
  dataRegistry?: PluginDataRegistry;
  dataMirror?: MainDataMirror;
  wakePlugin?: (pluginId: string, callerId?: string) => Promise<boolean>;
  dispatcher?: EventDispatcher;
}): Promise<ActivateResult> {
  const {
    registered,
    pluginDataRoot,
    createChannelForPlugin,
    dataRegistry,
    dataMirror,
    wakePlugin,
    dispatcher,
  } = params;
  const { manifest, pluginPath, source, bridge } = registered;

  // Before the channel is allocated: a plugin whose data directory cannot be
  // placed inside the root, cannot be created, or is not its own plain
  // directory there, must not activate at all, and nothing should be left behind for it. activate()
  // never runs, so deactivate() is not owed one either — only the Phase A
  // bridge needs reclaiming.
  let pluginDataPath: string;
  try {
    pluginDataPath = resolvePluginDataPath(pluginDataRoot, manifest.id);
    createDataDir(manifest.id, pluginDataPath);
    assertOwnPluginDataDir(pluginDataRoot, pluginDataPath);
  } catch (e) {
    bridge.dispose();
    return {
      ok: false,
      error: { kind: "activate-failed", message: (e as Error).message },
    };
  }

  const channelForPlugin = createChannelForPlugin?.(manifest.id);

  // Wire the channel into the bridge's lazy slot BEFORE activate() runs,
  // so any SDK call during activate() that needs the channel finds it.
  registered.setChannel(channelForPlugin);

  return activateNewShape(
    registered._resolved.entry,
    manifest,
    pluginPath,
    pluginDataPath,
    source,
    bridge,
    registered.eagerActivation,
    registered._getGate,
    channelForPlugin,
    dataRegistry,
    dataMirror,
    wakePlugin,
    dispatcher
  );
}

// A misbehaving plugin that never resolves its deactivate() would otherwise
// hang host shutdown forever. 3s is generous for synchronous cleanup and
// short enough that the user doesn't notice on quit.
export const DEACTIVATE_TIMEOUT_MS = 3000;

// Deactivation ordering is load-bearing: dispatcher dispose FIRST so late
// emits stop reaching this plugin; then plugin.deactivate(); then
// per-plugin bridge + require.cache bust once deactivate() settles.
// On timeout this returns a LateCleanup instead of disposing; the caller
// must keep the plugin out of reach until it settles.
export async function deactivatePluginBackend(params: {
  plugin: LoadedPlugin;
  dispatcher: EventDispatcher;
  timeoutMs: number;
}): Promise<LateCleanup | null> {
  const { plugin, dispatcher, timeoutMs } = params;

  // Late emits skip this plugin's handlers. Must precede deactivate().
  dispatcher.disposeAllForPlugin(plugin.manifest.id);

  // The bridge outlives deactivate() so outbound calls work throughout; the
  // stray-reference dispose and the cache bust follow it. The bust waits too:
  // busting while deactivate() still runs would let a re-require evaluate a
  // second module instance alongside the live one.
  return runDeactivate(
    plugin.manifest.id,
    () => plugin.deactivate(),
    timeoutMs,
    () => {
      plugin.bridge.dispose();
      bustPluginCache(plugin.pluginPath);
    }
  );
}

// Runs deactivate() under the guard timeout, then `cleanup`. A throwing
// deactivate() is logged and swallowed so it cannot block teardown. On
// overrun, cleanup is deferred to the returned LateCleanup.
async function runDeactivate(
  pluginId: string,
  deactivate: () => void | Promise<void>,
  timeoutMs: number,
  cleanup: () => void
): Promise<LateCleanup | null> {
  const deactivatePromise = Promise.resolve().then(deactivate);
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  void deactivatePromise.then(markSettled, markSettled);

  try {
    await withTimeout(
      deactivatePromise,
      timeoutMs,
      `${pluginId}: deactivate() exceeded ${timeoutMs}ms`
    );
  } catch (e) {
    log.error(`[${pluginId}] deactivate-failed: ${(e as Error).message}`);
    if (!settled) {
      let done = false;
      const dispose = () => {
        if (done) return;
        done = true;
        cleanup();
      };
      // catch before finally: a bare finally would re-raise the rejection
      // unhandled.
      const late = deactivatePromise
        .then(
          () => {},
          (lateErr) => {
            log.error(
              `[${pluginId}] deactivate-failed-after-timeout: ${(lateErr as Error).message}`
            );
          }
        )
        .finally(dispose);
      return { settled: late, dispose };
    }
  }
  cleanup();
  return null;
}

function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  message: string
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Also called by MainPluginRuntime.retire() so a dormant plugin that is retired
// does not retain stale modules in require.cache.
export function bustPluginCache(pluginPath: string): void {
  const rootPrefix = path.resolve(pluginPath) + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(rootPrefix)) {
      delete require.cache[key];
    }
  }
}

// Creates the root too. Fatal: the SDK promises the directory exists before
// activate() runs, so a plugin is never handed a path that does not.
function createDataDir(pluginId: string, pluginDataPath: string): void {
  try {
    mkdirSync(pluginDataPath, { recursive: true });
  } catch (e) {
    throw new Error(
      `could not create data directory ${pluginDataPath} for ${pluginId}: ${(e as Error).message}`
    );
  }
}

// Wraps bridge.log into the PluginLog shape (info/warn/error/debug).
// Each bridge is sealed to a single pluginId at construction, so the
// returned PluginLog inherits that attribution — no cross-plugin leakage.
function bridgeLog(bridge: PluginBridge): PluginLog {
  return {
    info: (...args: unknown[]) => bridge.log("info", args),
    warn: (...args: unknown[]) => bridge.log("warn", args),
    error: (...args: unknown[]) => bridge.log("error", args),
    debug: (...args: unknown[]) => bridge.log("debug", args),
  };
}

function buildMainEntryContext(
  manifest: PluginManifest,
  pluginPath: string,
  pluginDataPath: string,
  source: PluginSource,
  bridge: PluginBridge,
  getGate: () => AccessGate | null,
  channel?: PluginChannelHandle,
  dataRegistry?: PluginDataRegistry,
  dataMirror?: MainDataMirror,
  wakePlugin?: (pluginId: string, callerId?: string) => Promise<boolean>
): MainActivationContext<never> {
  const pluginId = manifest.id;

  // Build the data namespace: host reads (bridge.data) + own-key expose
  // (pluginDataRegistry) + renderer-owned key mirror. The pluginId is
  // bound at construction so a plugin can only expose under its own
  // namespace — not spoofable.
  const data = buildDataNamespace<never>(
    pluginId,
    bridge,
    getGate,
    dataRegistry,
    dataMirror,
    wakePlugin
  );

  return {
    pluginId,
    pluginVersion: manifest.version,
    pluginPath,
    pluginDataPath,
    source,
    log: bridgeLog(bridge),
    data,
    commands: bridge.commands,
    events: bridge.events,
    register(domain) {
      if (!channel) {
        log.warn(
          `[plugins] ctx.register called but no channel for ${pluginId}`
        );
        return { dispose: () => {} };
      }
      return channel.registerDomain(domain);
    },
  };
}

// Composes the `data` namespace for a main-entry plugin. Routes all key
// resolution through the shared resolveDataKey so no consumer
// decides local-vs-remote on its own.
function buildDataNamespace<C extends PluginContract>(
  pluginId: string,
  bridge: PluginBridge,
  getGate: () => AccessGate | null,
  dataRegistry?: PluginDataRegistry,
  dataMirror?: MainDataMirror,
  wakePlugin?: (pluginId: string, callerId?: string) => Promise<boolean>
): MainDataNamespace<C> {
  function route(key: string, op: "get" | "on") {
    return resolveDataKey({
      callerId: pluginId,
      key,
      op,
      // On the main side, all non-plugin keys are host keys — the main
      // process has no store label registry, so bare keys always delegate
      // to bridge.data.
      isHostKey: () => true,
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
      isLocallyExposed: (owner, localKey) => {
        if (!dataRegistry) return false;
        return dataRegistry.get(owner, localKey).exposed;
      },
      isRemotelyKnown: () => {
        // The main-side mirror doesn't expose a synchronous "is known"
        // probe. Return false so the resolver yields "unknown", which
        // triggers the correct wake-or-dual-park path.
        return false;
      },
    });
  }

  // Unverifiable, so cast rather than checked: the registry and mirror
  // hold untyped values, get resolves undefined on denied/unexposed paths
  // where the SDK promises the value type, and host-key on returns a plain
  // Disposable where own-key on promises DataSubscription.
  return {
    expose(key: string, initial: unknown) {
      if (!dataRegistry) {
        throw new Error(
          `[${pluginId}] data.expose is not available — plugin data registry not attached`
        );
      }
      return dataRegistry.expose(pluginId, key, initial);
    },

    get(key: string, args?: unknown): Promise<unknown> {
      const r = route(key, "get");

      // Host-key denial is an authoring error, not a legitimate absence
      // (denial applies only to foreign plugin keys).
      if (r.kind === "host") {
        return bridge.data.get(key as never, args);
      }
      if (r.kind === "invalid" || !r.granted) {
        return Promise.resolve(undefined);
      }
      if (r.process === "local" && dataRegistry) {
        const result = dataRegistry.get(r.owner!, r.localKey);
        return Promise.resolve(result.exposed ? result.value : undefined);
      }

      // "remote" / "unknown" — wake the target, re-read the local
      // registry, and only then fall back to the mirror.
      // Guard re-entrancy: a plugin cannot wake itself from inside its
      // own activate() — skip the wake when owner === pluginId. A wake the
      // runtime refuses as an activation cycle is treated as a failed wake.
      const doWake =
        wakePlugin && r.owner && r.owner !== pluginId
          ? wakePlugin(r.owner, pluginId).catch(() => false)
          : Promise.resolve(false);

      return doWake.then(() => {
        // After wake, the target may have exposed the key in the main
        // registry (if it's main-owned).
        if (dataRegistry) {
          const result = dataRegistry.get(r.owner!, r.localKey);
          if (result.exposed) return result.value;
        }
        // Fall back to the renderer mirror. The mirror's get sends
        // rdata-get to the renderer — it does NOT wake anything itself.
        if (dataMirror) {
          return dataMirror.get(pluginId, r.fullKey);
        }
        return undefined;
      });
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
          // eslint-disable-next-line @typescript-eslint/no-empty-function
          dispose() {},
          onEnd() {
            // eslint-disable-next-line @typescript-eslint/no-empty-function
            return { dispose() {} };
          },
        };
      }

      if (r.process === "local" && dataRegistry) {
        return dataRegistry.on(r.owner!, r.localKey, cb);
      }

      // Dual-park: register in the local registry (parked
      // subscriber) AND open the remote mirror subscription. Whichever
      // side exposes first delivers. Only one side can ever expose, so
      // there is no double delivery. `on` no longer picks a side, so
      // there is no wrong side to pick.
      const localSub = dataRegistry
        ? dataRegistry.on(r.owner!, r.localKey, cb)
        : null;
      const remoteSub = dataMirror
        ? dataMirror.on(pluginId, r.fullKey, cb)
        : null;

      return {
        dispose() {
          localSub?.dispose();
          remoteSub?.dispose();
        },
        onEnd(handler: (reason: string) => void) {
          // Fire from whichever side terminates.
          const localEnd = localSub?.onEnd?.(handler);
          const remoteEnd = remoteSub?.onEnd?.(handler);
          return {
            dispose() {
              localEnd?.dispose();
              remoteEnd?.dispose();
            },
          };
        },
      };
    },
  } as MainDataNamespace<C>;
}

// Phase A for new-shape plugins: runs register() synchronously to capture
// eagerActivation. Does not call activate().
function registerNewShape(
  entry: PluginMainEntry<never>,
  manifest: PluginManifest,
  pluginPath: string,
  source: PluginSource,
  bridge: PluginBridge,
  getGate: () => AccessGate | null,
  setChannel: (ch: PluginChannelHandle | undefined) => void
): RegisterResult {
  let eagerActivation = false;
  let returned: unknown;
  try {
    returned = entry.register({
      activateEagerly() {
        eagerActivation = true;
      },
      log: bridgeLog(bridge),
    });
  } catch (e) {
    bridge.dispose();
    // register() runs before activate(), so no subscriptions or domain
    // registrations exist yet — bridge cleanup is sufficient.
    const err = e as Error;
    return {
      ok: false,
      error: {
        kind: "register-failed",
        message: err.message,
        stack: err.stack,
      },
    };
  }

  // The undefined return type only binds TypeScript callers. An async
  // register() would keep running after Phase A, so a late
  // activateEagerly() would be lost.
  if (returned !== undefined) {
    let isThenable = false;
    try {
      isThenable =
        typeof (returned as { then?: unknown } | null)?.then === "function";
    } catch {
      // A throwing `then` getter is still an invalid return, not a crash.
    }
    bridge.dispose();
    // The plugin is already rejected as register-failed; its own rejection
    // carries nothing more and must not surface as unhandled. A fresh native
    // wrapper reads nothing off `returned` synchronously, so a hostile
    // Promise (throwing constructor getter, overridden catch) cannot throw
    // here; anything it throws later only rejects the wrapper.
    if (isThenable) new Promise((resolve) => resolve(returned)).catch(() => {});
    return {
      ok: false,
      error: {
        kind: "register-failed",
        message: `register() must return undefined, got ${isThenable ? "a Promise" : typeof returned}; register() is synchronous`,
      },
    };
  }

  return {
    ok: true,
    plugin: {
      manifest,
      pluginPath,
      source,
      bridge,
      entryShape: "main-entry",
      eagerActivation,
      setChannel,
      _resolved: { shape: "main-entry", entry },
      _getGate: getGate,
    },
  };
}

// Phase B for new-shape plugins: builds the activation context and calls
// activate(). Produces the LoadedPlugin record.
async function activateNewShape(
  entry: PluginMainEntry<never>,
  manifest: PluginManifest,
  pluginPath: string,
  pluginDataPath: string,
  source: PluginSource,
  bridge: PluginBridge,
  eagerActivation: boolean,
  getGate: () => AccessGate | null,
  channel?: PluginChannelHandle,
  dataRegistry?: PluginDataRegistry,
  dataMirror?: MainDataMirror,
  wakePlugin?: (pluginId: string, callerId?: string) => Promise<boolean>,
  dispatcher?: EventDispatcher
): Promise<ActivateResult> {
  const ctx = buildMainEntryContext(
    manifest,
    pluginPath,
    pluginDataPath,
    source,
    bridge,
    getGate,
    channel,
    dataRegistry,
    dataMirror,
    wakePlugin
  );
  try {
    await entry.activate(ctx);
  } catch (e) {
    // deactivate() is the plugin's only hook for resources the host cannot
    // see, and the SDK contract runs it after a failed activate() too.
    // Domain registrations are reclaimed by the caller's
    // pluginChannel.disposePlugin(). Host event subscriptions go first, as
    // on normal teardown, so no handler runs during or after cleanup.
    dispatcher?.disposeAllForPlugin(manifest.id);
    // Same timeout as normal teardown; the bridge stays alive until
    // deactivate() settles so cleanup can still log and call out.
    const lateCleanup = await runDeactivate(
      manifest.id,
      () => entry.deactivate({ log: ctx.log }),
      DEACTIVATE_TIMEOUT_MS,
      () => bridge.dispose()
    );
    const err = e as Error;
    return {
      ok: false,
      error: {
        kind: "activate-failed",
        message: err.message,
        stack: err.stack,
      },
      ...(lateCleanup ? { lateCleanup } : {}),
    };
  }

  return {
    ok: true,
    plugin: {
      manifest,
      pluginPath,
      source,
      bridge,
      entryShape: "main-entry",
      eagerActivation,
      // Teardown gets log only — ambient data/events/register calls during
      // deactivate() are a compile error. Capabilities the author retained
      // from activate() still work; the bridge, gate and port are all alive.
      deactivate: () => entry.deactivate({ log: ctx.log }),
    },
  };
}

// Plugins can throw anything; keep string message/stack and never throw while describing.
export function describeThrown(e: unknown): {
  message: string;
  stack?: string;
} {
  const fallback = "Plugin threw a non-error value while loading";
  try {
    if (typeof e === "object" && e !== null) {
      const obj = e as { message?: unknown; stack?: unknown };
      const read = (key: "message" | "stack"): string | undefined => {
        try {
          const v = obj[key];
          return typeof v === "string" && v ? v : undefined;
        } catch {
          return undefined;
        }
      };
      return {
        message: read("message") ?? (safeString(e) || fallback),
        stack: read("stack"),
      };
    }
    return { message: safeString(e) || fallback };
  } catch {
    return { message: fallback };
  }
}

function safeString(v: unknown): string {
  try {
    const s = String(v);
    return s === "[object Object]" ? "" : s;
  } catch {
    return "";
  }
}
