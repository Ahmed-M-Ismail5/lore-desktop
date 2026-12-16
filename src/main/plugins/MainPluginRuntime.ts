// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Main-process plugin runtime coordinator. Owns the subsystem references
// and drives the lifecycle: start() runs discovery + IPC wiring +
// activation; shutdown() reverses it.

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
} from "fs";
import path from "path";

import { PLUGIN_NAME_PATTERN } from "@lore-vcs/desktop-plugins-sdk/manifest";
import { ipcEvent } from "@shared/ipcEvents";
import { type AccessGate } from "@shared/plugins/accessGate";
import { type PluginPhase } from "@shared/plugins/pluginLifecycle";
import { app, MessageChannelMain, shell } from "electron";
import log from "electron-log";

import {
  createActivationEventBus,
  type ActivationEventBus,
} from "./activationEventBus";
import {
  createDevPluginWatcher,
  type DevPluginWatcherHandle,
} from "./dev/devPluginWatcher";
import {
  assertBuiltOutput,
  assertLinkableDir,
  FOLDER_CHANGED,
} from "./dev/linkDevFolder";
import { mainEventHub } from "./domains/mainEventHub";
import {
  describeValidationFailure,
  getHostVersion,
  validateEngine,
} from "./engineValidator";
import { createEventDispatcher } from "./eventDispatcher";
import {
  initHostEventForwarder,
  KNOWN_EVENT_TYPES,
} from "./hostEventForwarder";
import { enqueue } from "./install/installQueue";
import { createMainDataMirror, type MainDataMirror } from "./mainDataMirror";
import { attachMainStoreClient } from "./mainStoreClient";
import { makeLoggingGate } from "./makeLoggingGate";
import { describeManifestError, parseManifest } from "./manifestParser";
import { attachPluginChannel } from "./pluginChannel";
import { PLUGIN_DATA_DIR } from "./pluginDataPath";
import {
  createPluginDataRegistry,
  type PluginDataRegistry,
} from "./pluginDataRegistry";
import { discoverPlugins, userRoot } from "./pluginDiscovery";
import {
  activatePlugin,
  bustPluginCache,
  DEACTIVATE_TIMEOUT_MS,
  deactivatePluginBackend,
  describeThrown,
  loadAndRegisterPlugin,
} from "./pluginLoader";
import { userSafeLoadError } from "./pluginLoadError";
import {
  deletePlugin,
  getAll,
  getById,
  markErrored,
  markMissing,
  setUserDisabled,
  upsertPlugin,
  type PluginRegistryRecord,
} from "./pluginRegistryRepo";
import { initRendererBridgeServer } from "./rendererBridgeServer";
import { attachRendererHostCommandClient } from "./rendererHostCommandClient";
import {
  isPathInside,
  isReconciledPathEqual,
  isRealPathInsideRoot,
  realpathWithVfsFallback,
} from "../utils/resolveInsideDirectory";

import type { EventDispatcher } from "./eventDispatcher";
import type { HostEventForwarder } from "./hostEventForwarder";
import type { MainStoreClientHandle } from "./mainStoreClient";
import type { PluginChannelMain } from "./pluginChannel";
import type {
  LateCleanup,
  LoadedPlugin,
  RegisteredPlugin,
} from "./pluginLoader";
import type { ValidPlugin } from "./pluginManager/state";
import type { RendererBridgeServer } from "./rendererBridgeServer";
import type { RendererHostCommandClientHandle } from "./rendererHostCommandClient";
import type { Disposable, PluginManifest } from "@lore-vcs/desktop-plugins-sdk";
import type {
  PluginMgmtInstallProgressPayload,
  PluginMgmtLinkDevResult,
  PluginRendererEntryPayload,
  PluginRendererErrorStage,
} from "@shared/plugins/pluginManagementIpc";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

const README_MAX_BYTES = 1024 * 1024;

// Phase A require()s synchronously on the main thread at boot, so a slow
// module stalls startup; this makes the culprit attributable in the log.
const PHASE_A_WARN_MS = 100;

// Tags the one teardown that is not the end of the plugin's life: a dev reload
// re-mounts the same id straight after. Absent on every other path, so the
// renderer can keep disposing contributions unconditionally without it.
type DeactivationReason = "reload";

// During app quit, Electron may dispose the render frame (WebFrameMain)
// before the WebContents object is fully destroyed. `wc.isDestroyed()`
// returns false but `wc.send()` throws because the underlying frame is
// gone. This predicate matches only that specific Electron teardown error
// so unrelated send failures still surface.
function isDisposedFrameError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message;
  return (
    msg.includes("Render frame was disposed") ||
    msg.includes("render frame was disposed")
  );
}

// Single source for the plugin-data root, mirroring userRoot() for the
// plugins root. Read per activation, never captured, so it follows the
// userData location applyAppIdentity() pins at startup.
function pluginDataRoot(): string {
  return path.join(app.getPath("userData"), PLUGIN_DATA_DIR);
}

export interface MainPluginRuntimeDeps {
  ipcMain: Electron.IpcMain;
  devPaths?: string[];
  // Injectable so tests can arm dev watchers without a real fs.watch.
  createDevWatcher?: typeof createDevPluginWatcher;
  // Optional so test harnesses can drive the runtime without a real
  // BrowserWindow. When absent, host-command + repository clients are not
  // attached and their handlers reject with a clear "not attached" error.
  mainWindow?: Electron.BrowserWindow;
  getWebContents: () => Electron.WebContents[];
  getCurrentRepository: () => { path: string; name: string } | null;
}

export class MainPluginRuntime {
  // Instantiated in start() so the runtime owns construction order; `!`
  // because TS can't see through the start() initialization.
  dispatcher!: EventDispatcher;

  eventBus!: ActivationEventBus;
  eventForwarder!: HostEventForwarder;

  // Null until start() wires them.
  bridgeServer: RendererBridgeServer | null = null;
  hostCommandClient: RendererHostCommandClientHandle | null = null;
  mainStoreClient: MainStoreClientHandle | null = null;

  // Null-prototype, like every other id-keyed record here: plugin ids are
  // user-controlled, so `active["toString"]` must miss rather than hand a
  // function to code expecting a LoadedPlugin.
  active: Record<string, LoadedPlugin> = Object.create(null);
  // Phase A records: module loaded + register() run, but activate() not yet
  // called. Keyed by plugin id. Consumed by activate() to run Phase B.
  // Deleted on deactivate (require.cache bust invalidates the record).
  private readonly registered: Record<string, RegisteredPlugin> =
    Object.create(null);
  private readonly gates: Record<string, AccessGate> = Object.create(null);
  private readonly phases: Record<string, PluginPhase> = Object.create(null);
  // Write-through mirror of SQLite errored state. Seeded empty at startup
  // (nothing reads persisted errored state during init — the registry is
  // UI-only). Updated alongside markErrored at every call site via setErrored.
  private readonly erroredPlugins: Record<string, string> = Object.create(null);
  activating: Record<string, Promise<void> | undefined> = Object.create(null);
  // Symmetric to `activating`: tracks in-flight deactivation promises so
  // activate() can serialize behind a pending teardown. Without this, a
  // fresh activation interleaves mint/dispose with the old teardown.
  private readonly deactivating: Record<string, Promise<unknown>> =
    Object.create(null);
  // Wait-for edges: waitingOn[caller][target] counts wakes a backend issued
  // while its own activation or teardown was in flight. A wake whose target
  // reaches back to the caller through these edges can never finish, so
  // wakePlugin refuses it instead of awaiting a circular promise.
  private readonly waitingOn: Record<string, Record<string, number>> =
    Object.create(null);
  // Plugins whose deactivate() overran its timeout and is still running.
  // They stay unreachable until it settles — see trackLateCleanup.
  private readonly lateCleanups: Record<string, LateCleanup> =
    Object.create(null);
  private shuttingDown = false;
  // Set when shutdown() snapshots `active`. An activation settling after
  // this is in no sweep, so it cleans up after itself on the spot.
  private activeSwept = false;
  // Their deactivate() still needs the bridges and channel that shutdown's
  // later sweeps dispose, so shutdown drains these first.
  private postSnapshotTeardowns: Promise<void>[] = [];
  // Per-plugin activation epoch. Incremented at the start of each
  // activate() run so the renderer's ack can be matched to the current
  // cycle. Stale acks (from dead activation cycles) are ignored, preventing
  // a late ack from pre-resolving the next cycle's readiness barrier.
  // Strictly increasing per id for the process lifetime — never reset, retire()
  // included, or a reloaded instance would reuse the retired one's epoch.
  private readonly activationEpoch: Record<string, number> =
    Object.create(null);
  // Ids the user has switched off. A disabled plugin stays in validPlugins
  // (enable() needs its manifest and path) but is otherwise invisible: no
  // Phase A record, no gate, no phase, and every wake path refuses it.
  // Null-prototype because plugin ids are user-controlled strings.
  private readonly userDisabled: Record<string, true> = Object.create(null);
  // Ids whose renderer-entry contributions (tabs, pages, slots) are live in
  // the renderer right now. Seeded from the boot snapshot; cleared when the
  // renderer is told to dispose them (disable, retire, replace) and re-armed
  // when the renderer acks a pushed entry on PLUGIN_RENDERER_ENTRY_REGISTERED.
  // A loaded plugin with a renderer entry that is not live here needs an app
  // restart — that is what needsRestart reports.
  private readonly rendererLive: Record<string, true> = Object.create(null);
  // Renderer-tier load failures reported by host renderer code, kept apart
  // from erroredPlugins: the main tier may be running fine, so these must not
  // make the plugin un-wakeable. Cleared on the next Phase A load and on the
  // renderer's registration ack.
  private readonly rendererErrors: Record<string, string> = Object.create(null);
  // Why a further copy of an id was not loaded at startup. Kept apart from
  // erroredPlugins and the row's error: the copy that won the id is running,
  // so this must neither make it un-wakeable nor be cleared by its activation.
  private readonly duplicateIdErrors: Record<string, string> =
    Object.create(null);
  // Per-plugin, strictly increasing; the renderer uses it as the import
  // cache-buster and echoes it back on its registration ack. Boot mints none:
  // the renderer imports boot entries from its own startup snapshot.
  private readonly rendererGeneration: Record<string, number> =
    Object.create(null);
  // One fs watcher per dev-source plugin, closed on retire and on shutdown.
  // `pendingReloads` is the coalescing flag per id — see scheduleReload.
  // Null-prototype because plugin ids are user-controlled strings.
  private readonly devWatchers: Record<string, DevPluginWatcherHandle> =
    Object.create(null);
  private readonly pendingReloads: Record<string, true> = Object.create(null);
  // Mutated only through addValidPlugin/removeValidPlugin, which keep the
  // indexes below in step; read-only to everything outside the class.
  private readonly validPluginList: ValidPlugin[] = [];
  get validPlugins(): readonly ValidPlugin[] {
    return this.validPluginList;
  }
  // Id index over validPlugins. getInstalledManifest is on the hot path for
  // every renderer bridge message, and a .find() scan there is O(plugins) per
  // message. Holds the FIRST entry per id — what every .find() over
  // validPlugins returns — because discovery can list one id more than once
  // (bundled + user + dev), and identity must agree with the lifecycle code.
  // Null-prototype for the same reason as pluginPathIndex below.
  private readonly validPluginIndex: Record<string, ValidPlugin> =
    Object.create(null);
  // Null-prototype: ids are user-controlled, and retire() feeds this lookup
  // straight into bustPluginCache, which would be handed a function if an
  // id like "toString" resolved through the prototype.
  pluginPathIndex: Record<string, string> = Object.create(null);
  initMs: number | null = null;
  pluginChannel: PluginChannelMain | null = null;
  dataRegistry: PluginDataRegistry | null = null;
  dataMirror: MainDataMirror | null = null;
  ports: Record<string, Electron.MessagePortMain> = Object.create(null);

  private readonly deps: MainPluginRuntimeDeps;
  private started = false;
  private hubSubscription: Disposable | null = null;

  constructor(deps: MainPluginRuntimeDeps) {
    this.deps = deps;
  }

  // `dead` is terminal: shutdown has run, and a late-settling activation or
  // teardown must not resurrect a plugin into an inbound-accepting phase.
  private setPhase(pluginId: string, phase: PluginPhase): void {
    if (this.phases[pluginId] === "dead") return;
    this.phases[pluginId] = phase;
  }

  // Single choke point for errored state: updates both the in-memory mirror
  // and the SQLite registry so callers never diverge.
  private setErrored(pluginId: string, message: string | null): void {
    if (message) {
      this.erroredPlugins[pluginId] = message;
    } else {
      delete this.erroredPlugins[pluginId];
    }
    markErrored(pluginId, message);
  }

  // The registry is a cache rebuilt from disk every boot, so a row whose
  // folder is gone is deleted rather than kept as a permanent "not found"
  // entry. A user-source row that was not discovered and sits outside the
  // current plugins root is treated the same way: that is what a plugin left
  // behind in the old ~/.urc/plugins root looks like, and there is no
  // migration for it by design. Bundled and dev rows whose folder still
  // exists are kept — a dev path simply not passed this run is not stale.
  private async pruneStaleRegistryRows(
    rows: PluginRegistryRecord[],
    discoveredIds: string[]
  ): Promise<void> {
    const discovered: Record<string, true> = Object.create(null);
    for (const id of discoveredIds) discovered[id] = true;
    const root = (await realpathOrNull(userRoot())) ?? path.resolve(userRoot());

    for (const row of rows) {
      if (discovered[row.id]) continue;
      let reason: string | null = null;
      if (!existsSync(row.path)) {
        reason = "folder missing";
      } else if (row.source === "user") {
        // realpath row.path too, not just root — comparing a realpath'd root
        // against a merely lexical path can misjudge a genuinely-inside row
        // on a VFS mount. Falls back to the lexical form if realpath fails.
        // row.path is itself the realpath stored at discovery, not a path
        // joined onto userRoot(), so isRealPathInsideRoot's shared-prefix
        // assumption doesn't strictly hold here — same as the uninstall
        // containment check below, which reconciles row.path the same way.
        const realRowPath = await realpathWithVfsFallback(row.path).catch(() =>
          path.resolve(row.path)
        );
        if (
          !(await isRealPathInsideRoot(userRoot(), root, row.path, realRowPath))
        ) {
          reason = "outside the plugins root";
        }
      }
      if (!reason) continue;
      deletePlugin(row.id);
      log.info(
        `[plugins] pruned registry row for ${row.id}: ${reason} (${row.path})`
      );
    }
  }

  // Installed plugins the host currently offers: everything in validPlugins
  // minus the ones the user switched off.
  private enabledValidPlugins(): ValidPlugin[] {
    return this.validPlugins.filter((p) => !this.userDisabled[p.id]);
  }

  // The only two ways validPlugins changes, so the indexes cannot drift from
  // it. Public so tests can seed entries without bypassing the indexes.
  //
  // validPluginIndex keeps the first entry for an id (see its declaration).
  // pluginPathIndex keeps the last, matching the renderer's pluginPaths
  // snapshot, so with a duplicate id the two can name different folders.
  addValidPlugin(entry: ValidPlugin): void {
    this.validPluginList.push(entry);
    this.validPluginIndex[entry.id] ??= entry;
    this.pluginPathIndex[entry.id] = entry.path;
  }

  // Removes the first entry for the id — the indexed one — then re-derives
  // both indexes from what remains: first survivor for validPluginIndex, last
  // for pluginPathIndex. Dropping the path outright would leave the protocol
  // handler unable to serve a surviving duplicate's bundles.
  private removeValidPlugin(pluginId: string): void {
    const isId = (p: ValidPlugin): boolean => p.id === pluginId;
    const idx = this.validPluginList.findIndex(isId);
    if (idx >= 0) this.validPluginList.splice(idx, 1);
    const first = this.validPluginList.find(isId);
    const last = this.validPluginList.findLast(isId);
    if (first && last) {
      this.validPluginIndex[pluginId] = first;
      this.pluginPathIndex[pluginId] = last.path;
    } else {
      delete this.validPluginIndex[pluginId];
      delete this.pluginPathIndex[pluginId];
    }
  }

  // Phase A for a single plugin: require() the module and run register().
  // On success the plugin holds a Phase A record, a minted gate and the
  // "loaded" phase; on failure it is marked errored and stays unloaded.
  // Shared by start(), activate()'s fallback, enable() and install.
  private loadPhaseA(entry: ValidPlugin): boolean {
    // A second module instance must not run beside the one still inside its
    // overrunning deactivate(). Row only, like reload's refuse: the mirror
    // would make the plugin un-wakeable after the old instance finishes.
    if (this.lateCleanups[entry.id]) {
      const msg =
        "previous instance is still shutting down; reload once its deactivate() finishes";
      log.warn(`[${entry.id}] Phase A refused — ${msg}`);
      markErrored(entry.id, msg);
      return false;
    }
    const startedAt = Date.now();
    try {
      const result = loadAndRegisterPlugin({
        manifest: entry.manifest,
        pluginPath: entry.path,
        source: entry.source,
        dispatcher: this.dispatcher,
        getGate: () => this.getGate(entry.id),
        createDataForPlugin: this.mainStoreClient?.createDataForPlugin,
        createChannelForPlugin: this.pluginChannel?.createChannelForPlugin,
      });
      if (!result.ok) {
        let msg: string;
        if (result.error.kind === "require-failed") {
          msg = userSafeLoadError(
            entry.id,
            entry.source,
            result.error,
            `Phase A failed — ${result.error.kind}`
          );
        } else {
          msg = `${result.error.kind}: ${result.error.message}`;
          log.error(
            `[${entry.id}] Phase A failed — ${result.error.kind}: ${result.error.message}`
          );
        }
        this.setErrored(entry.id, msg);
        return false;
      }
      this.registered[entry.id] = result.plugin;
      this.gates[entry.id] = makeLoggingGate(entry.id, entry.manifest.access);
      this.setPhase(entry.id, "loaded");
      delete this.rendererErrors[entry.id];
      return true;
    } catch (e) {
      const msg = userSafeLoadError(
        entry.id,
        entry.source,
        describeThrown(e),
        "Phase A threw"
      );
      this.setErrored(entry.id, msg);
      return false;
    } finally {
      const ms = Date.now() - startedAt;
      if (ms > PHASE_A_WARN_MS) {
        log.warn(
          `[${entry.id}] phase-a-ms=${ms} exceeds ${PHASE_A_WARN_MS}ms; require() and register() block the main process`
        );
      } else {
        log.debug(`[${entry.id}] phase-a-ms=${ms}`);
      }
    }
  }

  // Watch a dev plugin's folder so a rebuild reloads it. The factory throws
  // when the folder is gone, and one stale dev row must not abort start().
  private armDevWatcher(entry: ValidPlugin): void {
    if (entry.source !== "dev") return;
    this.closeDevWatcher(entry.id);
    const create = this.deps.createDevWatcher ?? createDevPluginWatcher;
    try {
      this.devWatchers[entry.id] = create({
        pluginId: entry.id,
        dir: entry.path,
        onChange: () => this.scheduleReload(entry.id),
      });
    } catch (e) {
      log.warn(
        `[plugins] could not watch dev plugin ${entry.id} at ${entry.path}: ${(e as Error).message}`
      );
    }
  }

  private closeDevWatcher(pluginId: string): void {
    const handle = this.devWatchers[pluginId];
    if (!handle) return;
    // Dropped before the close so a throwing handle cannot leave a dead
    // watcher in the map (or abort shutdown's loop over the others).
    delete this.devWatchers[pluginId];
    try {
      handle.close();
    } catch (e) {
      log.warn(
        `[plugins] dev watcher close threw for ${pluginId}: ${(e as Error).message}`
      );
    }
  }

  // The flag clears when the reload starts, not when it finishes: a save
  // during a running reload queues exactly one more pass, and a burst before
  // it starts collapses into one. Nothing may throw out of here — it runs from
  // an fs.watch callback — including enqueue's synchronous throw.
  private scheduleReload(pluginId: string): void {
    if (this.pendingReloads[pluginId]) return;
    this.pendingReloads[pluginId] = true;
    try {
      void enqueue(async () => {
        delete this.pendingReloads[pluginId];
        await this.reload(pluginId);
      }).catch((e) => {
        log.warn(
          `[plugins] reload of ${pluginId} failed: ${(e as Error).message}`
        );
      });
    } catch (e) {
      delete this.pendingReloads[pluginId];
      log.warn(
        `[plugins] reload of ${pluginId} was not queued: ${(e as Error).message}`
      );
    }
  }

  // Discovery + IPC wiring + eager activation.
  async start(): Promise<void> {
    if (this.started) {
      throw new Error("MainPluginRuntime.start() called twice");
    }
    this.started = true;

    const initStart = Date.now();
    log.info("[plugins] init start");

    this.eventBus = createActivationEventBus();
    this.dispatcher = createEventDispatcher();
    this.registerRuntimeOwnedIpcHandlers();

    this.eventForwarder = initHostEventForwarder({
      dispatcher: this.dispatcher,
    });

    // Bridge mainEventHub → hostEventForwarder so main-domain events
    // (e.g. fs.changed from the fs watcher) reach plugin subscribers.
    this.hubSubscription = mainEventHub.on((key, payload) => {
      this.eventForwarder.emit(key, payload);
    });

    setMainPluginRuntime(this);

    // Wire the renderer bridge server now so renderer-originated IPC has
    // handlers registered before any BrowserWindow finishes loading. It
    // forwards into the same router/dispatcher as the main bridge, keeping
    // enforcement centralized.
    this.bridgeServer = initRendererBridgeServer({
      ipcMain: this.deps.ipcMain,
      dispatcher: this.dispatcher,
      getInstalledManifest: (pluginId) => this.getInstalledManifest(pluginId),
      getPhase: (pluginId) => this.getPhase(pluginId),
      broadcastToRenderers: (channel, payload) => {
        this.broadcast(channel, payload);
      },
      eventBus: this.eventBus,
      wakePlugin: (pluginId) => this.wakePlugin(pluginId),
      getPluginPort: (pluginId) => this.ports[pluginId] ?? null,
    });

    // Skipped without a real BrowserWindow; streaming host-command handlers
    // then reject with a clear "not attached" error if invoked.
    if (this.deps.mainWindow) {
      this.hostCommandClient = attachRendererHostCommandClient(
        this.deps.ipcMain,
        this.deps.mainWindow
      );
      this.mainStoreClient = attachMainStoreClient(
        this.deps.ipcMain,
        this.deps.mainWindow
      );
    }

    this.dataRegistry = createPluginDataRegistry();

    // Mirror for renderer-owned plugin data keys. Main-side plugins can
    // subscribe to keys exposed in the renderer registry via ctx.data.on.
    // Messages ride the existing PLUGIN_MESSAGE_TO_RENDERER broadcast.
    this.dataMirror = createMainDataMirror({
      sendChannelMessage: (callerId, message) => {
        // Reverse-direction data messages carry the real caller plugin id
        // so the renderer can echo it back, and the inbound gate validates
        // the caller's phase/liveness like any other message. The old
        // "__host__" sentinel was retired because it bypassed the
        // inbound gate entirely.
        this.broadcast(ipcEvent.PLUGIN_MESSAGE_TO_RENDERER, {
          pluginId: callerId,
          message,
        });
      },
    });

    this.pluginChannel = attachPluginChannel({
      ipcMain: this.deps.ipcMain,
      broadcast: (channel, payload) => this.broadcast(channel, payload),
      // Via the accessors, not the raw records: they are the choke point
      // where a user-disabled plugin is reported as unknown.
      getGate: (pluginId) => this.getGate(pluginId),
      getPhase: (pluginId) => this.getPhase(pluginId),
      wakePlugin: (pluginId, callerId) => this.wakePlugin(pluginId, callerId),
      getTargetInfo: (pluginId) => this.getTargetInfo(pluginId),
      dataRegistry: this.dataRegistry,
      dataMirror: this.dataMirror ?? undefined,
    });

    const hostVersion = getHostVersion();

    // The user's disable choices are the one piece of registry state that
    // survives rediscovery, so they must be read before the upserts below
    // overwrite the rest of each row.
    const registryRows = getAll();
    const disabledIds: Record<string, true> = Object.create(null);
    for (const row of registryRows) {
      if (row.userDisabled) disabledIds[row.id] = true;
    }

    // A linked dev plugin outlives the session that linked it, but discovery
    // only sees the paths it is handed, so every dev row still on disk is
    // replayed as a dev path; the existsSync pre-check keeps a missing folder
    // a prune, not a refusal. The link-time location check is repeated for
    // replayed rows: a linked folder can be replaced between sessions, and a
    // symlink into the app, its resources or the plugins root would otherwise
    // be mounted unchecked at boot. CLI --plugin-dev-path entries are an
    // explicit per-run opt-in and are not re-checked.
    const persistedDevPaths: string[] = [];
    const refusedDevRows: Record<string, string> = Object.create(null);
    for (const row of registryRows) {
      if (row.source !== "dev" || !existsSync(row.path)) continue;
      try {
        await assertLinkableDir(row.path, this);
        persistedDevPaths.push(row.path);
      } catch (e) {
        refusedDevRows[row.id] = (e as Error).message;
      }
    }

    // The CLI and a persisted row can name the same folder; undeduped it
    // would be upserted twice and pushed to validPlugins twice. Keys are
    // filesystem paths, hence the null prototype.
    const seenPaths: Record<string, true> = Object.create(null);
    const discovered = discoverPlugins({
      devPaths: [...(this.deps.devPaths ?? []), ...persistedDevPaths],
    }).filter((candidate) => {
      if (seenPaths[candidate.path]) return false;
      seenPaths[candidate.path] = true;
      return true;
    });
    log.info(`[plugins] discovered ${discovered.length} candidate(s)`);

    const validIds: string[] = [];
    // First candidate to parse claims an id, in discovery order (bundled, then
    // user, then CLI dev paths, then persisted dev links). A later copy would
    // overwrite the winner's registry row and share its pluginDataPath, so it
    // is refused outright, even when the winner then fails its engine check.
    const claimedIds: Record<string, { source: string; path: string }> =
      Object.create(null);
    let duplicateRefused = false;

    for (const { source, path: pluginPath } of discovered) {
      const parse = parseManifest(pluginPath, source);
      if (!parse.ok) {
        log.error(
          `[plugins] manifest parse failed at ${pluginPath}: ${describeManifestError(parse.error)}`
        );
        continue;
      }
      const manifest = parse.manifest;

      const winner = claimedIds[manifest.id];
      if (winner) {
        const message = `Another copy of "${manifest.id}" (${source}, ${pluginPath}) was not loaded: the id is already provided by ${winner.source} ${winner.path}`;
        log.error(`[plugins] duplicate plugin id — ${message}`);
        const earlier = this.duplicateIdErrors[manifest.id];
        this.duplicateIdErrors[manifest.id] = earlier
          ? `${earlier}; ${message}`
          : message;
        duplicateRefused = true;
        continue;
      }
      claimedIds[manifest.id] = { source, path: pluginPath };

      if (disabledIds[manifest.id]) {
        this.userDisabled[manifest.id] = true;
      }

      const engine = validateEngine(hostVersion, manifest.enginesLore);
      if (!engine.ok) {
        const msg = describeValidationFailure(engine);
        log.error(`[plugins] ${manifest.id}: ${msg}`);
        upsertPlugin({
          id: manifest.id,
          source,
          path: pluginPath,
          manifest,
          enabled: true,
          error: msg,
        });
        validIds.push(manifest.id);
        continue;
      }

      upsertPlugin({
        id: manifest.id,
        source,
        path: pluginPath,
        manifest,
        enabled: true,
        error: null,
      });
      validIds.push(manifest.id);
      this.addValidPlugin({
        id: manifest.id,
        manifest,
        source,
        path: pluginPath,
      });
    }

    await this.pruneStaleRegistryRows(registryRows, validIds);
    await pruneInstallLeftovers();
    // Rows that survive pruning but were not discovered (broken manifest, a
    // bundled one an app update dropped, a dev link that failed the location
    // check) keep their user_disabled choice and are listed as not loaded.
    markMissing(validIds);

    // A refused dev row is kept, not dropped: the Plugins screen must say why
    // the link did not load, and listRecords prefers row.error over its
    // "not discovered at startup" fallback. markErrored only, like reload's
    // refuse — the plugin never reached validPlugins, so there is no
    // in-memory mirror entry to keep in step.
    let refusalRecorded = false;
    for (const id of Object.keys(refusedDevRows)) {
      const message = refusedDevRows[id];
      log.warn(
        `[plugins] persisted dev plugin ${id} not discovered: ${message}`
      );
      // An id discovered from another provenance this run — a CLI dev path, or
      // a user install of the same id — already had its row refreshed by the
      // upserts above. Stamping the refusal there would blame a plugin that is
      // running from a path this check never judged.
      if (validIds.includes(id)) continue;
      markErrored(id, message);
      refusalRecorded = true;
    }

    // Phase A: eager module load for every enabled plugin. require() +
    // register() run here; activate() is deferred to Phase B. require()
    // evaluates the plugin's whole module body, so Phase A is neither free nor
    // side-effect-free. What holds is that it performs no granted operation:
    // register() gets only log and activateEagerly(); data, events and
    // commands arrive with the ctx passed to activate().
    const enabledPlugins = this.enabledValidPlugins();
    let phaseARegistered = 0;
    for (const plugin of enabledPlugins) {
      if (this.loadPhaseA(plugin)) phaseARegistered++;
    }
    log.info(
      `[plugins] phase-a registered ${phaseARegistered} of ${enabledPlugins.length} enabled plugin(s) (${this.validPlugins.length} installed)`
    );

    // Every dev entry, user-disabled ones included: a rebuild must still
    // refresh that plugin's registry row, and reload() keeps the disable.
    for (const plugin of this.validPlugins) this.armDevWatcher(plugin);

    // Boot entries are already live: the renderer imports them from the
    // snapshot it pulls on mount. No PLUGIN_RENDERER_ENTRY is pushed here —
    // doing so would make the renderer import every entry a second time.
    for (const plugin of this.enabledValidPlugins()) {
      if (plugin.manifest.renderer) this.rendererLive[plugin.id] = true;
    }

    // Eager activation: plugins that called activateEagerly() during
    // register() activate now. Serial: activate() awaits the plugin's
    // activate() callback, and parallel runs would race gate minting
    // and channel allocation.
    // Nothing here waits for the renderer: an eager backend, and any dormant
    // backend it wakes, may finish activate() before its renderer entry's
    // register() runs. Do not build on renderer registration coming first.
    for (const plugin of this.enabledValidPlugins()) {
      const reg = this.registered[plugin.id];
      if (reg?.eagerActivation) {
        await this.activate(plugin.id);
      }
    }

    // A renderer already on screen (a restart of the runtime, not of the app)
    // would otherwise never hear about these refusals: nothing else in start()
    // broadcasts, because a fresh renderer pulls the list itself.
    if (refusalRecorded || duplicateRefused) this.broadcastChanged();

    this.initMs = Date.now() - initStart;
    log.info(`[plugins] plugin-manager-init-ms=${this.initMs}`);
  }

  // IPC handlers the runtime owns directly (not delegated to a subsystem
  // file like rendererBridgeServer).
  private registerRuntimeOwnedIpcHandlers(): void {
    // Renderer requests its per-plugin transport port after PLUGIN_ACTIVATED.
    // event.sender pins the port to the requesting renderer; access gates
    // still enforce even if a renderer claims a different plugin's id.
    this.deps.ipcMain.handle(
      ipcEvent.PLUGIN_REQUEST_PORT,
      (event, envelope: { pluginId: unknown }) => {
        if (typeof envelope?.pluginId !== "string") return;
        if (!this.active[envelope.pluginId]) return;
        this.dispatchPort(envelope.pluginId, event.sender);
      }
    );

    // Renderer-side hostEventBridgeMiddleware fires every host event over
    // this fire-and-forget channel. Re-validate the type against the
    // runtime Set (defense in depth — the IPC payload is type-erased);
    // unknown types log a warning and drop.
    this.deps.ipcMain.on(
      ipcEvent.HOST_EVENT_EMIT,
      (
        _event,
        envelope: { type: unknown; payload: unknown } | null | undefined
      ) => {
        if (
          !envelope ||
          typeof envelope.type !== "string" ||
          !KNOWN_EVENT_TYPES.has(envelope.type)
        ) {
          log.warn(
            `[plugins] HOST_EVENT_EMIT received unknown or malformed envelope: ${JSON.stringify(envelope)}`
          );
          return;
        }
        this.eventForwarder.emit(envelope.type, envelope.payload);
      }
    );

    // Renderer acks that it has fully processed a plugin's activation
    // (gate built + bridge registered). Resolves the per-plugin readiness
    // barrier in mainStoreClient so queued data ops can proceed.
    //
    // NOTE: store invokes target the main window's renderer, but any
    // renderer's ack resolves readiness. Multi-window correctness (ensuring
    // the ack comes from the window that will actually serve the store
    // invoke) is a known follow-up.
    this.deps.ipcMain.on(
      ipcEvent.PLUGIN_ACTIVATED_ACK,
      (
        _event,
        envelope: { pluginId: unknown; epoch?: unknown } | null | undefined
      ) => {
        if (!envelope || typeof envelope.pluginId !== "string") return;
        const pluginId = envelope.pluginId;
        if (!this.validPlugins.some((p) => p.id === pluginId)) {
          log.warn(
            `[plugins] PLUGIN_ACTIVATED_ACK for unknown pluginId: ${pluginId}`
          );
          return;
        }
        // Acks without an epoch (undefined) are treated as stale: all
        // senders are in-repo and updated together, so a missing epoch
        // means a code-path that wasn't updated — safer to ignore than
        // to pre-resolve the wrong cycle's barrier.
        const ackEpoch =
          typeof envelope.epoch === "number" ? envelope.epoch : undefined;
        const currentEpoch = this.activationEpoch[pluginId];
        if (ackEpoch === undefined || ackEpoch !== currentEpoch) {
          log.debug(
            `[plugins] PLUGIN_ACTIVATED_ACK stale epoch for ${pluginId}: ack=${ackEpoch} current=${currentEpoch}`
          );
          return;
        }
        this.mainStoreClient?.markPluginReady(pluginId);
        // Re-drive mirror subscriptions on EVERY valid ack — each one proves
        // a renderer is alive and listening. Electron silently drops sends
        // made while no renderer is up, and a renderer reload empties the
        // renderer's subscription table, so any ack may be the first one a
        // given renderer instance has sent. redrive() is idempotent — one
        // message per live mirror, carrying that mirror's existing subId.
        this.dataMirror?.redrive();
      }
    );

    // Renderer invokes on mount to rehydrate the per-plugin bridge
    // registry. Discovery + activation run before React attaches its IPC
    // listeners, and Electron drops send() messages to listeners that
    // don't exist yet — this returns what was broadcast-and-missed.
    this.deps.ipcMain.handle(ipcEvent.PLUGIN_GET_INITIAL_STATE, () => {
      const activePlugins = Object.values(this.active).map((p) => ({
        pluginId: p.manifest.id,
        version: p.manifest.version,
        source: p.source,
        access: p.manifest.access,
        trust: p.manifest.trust,
        epoch: this.activationEpoch[p.manifest.id] ?? 0,
      }));

      // Plugins currently inside activatePlugin() — gate minted and
      // ANNOUNCE broadcast sent, but not yet in `this.active`. A renderer
      // that (re)loads during this window would miss the broadcast and
      // never build the gate, causing the 30s readiness timeout.
      //
      // Gate presence is NOT a valid proxy here: gates are now minted at
      // Phase A (load) for every installed plugin and persist until
      // shutdown. Deriving from gates would include every dormant plugin.
      // The authoritative signal is the lifecycle phase: only "activating"
      // means activation has begun but not completed.
      const announcedPlugins: {
        pluginId: string;
        access: readonly string[];
        epoch: number;
      }[] = [];
      for (const pluginId of Object.keys(this.phases)) {
        if (this.phases[pluginId] !== "activating") continue;
        const entry = this.validPlugins.find((p) => p.id === pluginId);
        if (entry) {
          announcedPlugins.push({
            pluginId,
            access: entry.manifest.access,
            epoch: this.activationEpoch[pluginId] ?? 0,
          });
        }
      }

      // Renderer needs these in dev mode to serve plugin surfaces via Vite's
      // /@fs/ path; production builds use the urc-plugin:// protocol instead.
      // Disabled plugins are omitted so the renderer cannot resolve — and
      // therefore cannot load — a switched-off plugin's assets.
      const pluginPaths: Record<string, string> = Object.create(null);
      for (const plugin of this.enabledValidPlugins()) {
        pluginPaths[plugin.id] = plugin.path;
      }

      // Every discovered plugin that passed the engine check and is not
      // disabled, regardless of activation state. Dormant plugins' renderer
      // entries must still load so they can paint UI without waking their
      // backend; eager backends have usually activated by now. Derived from
      // validPlugins (not active) so the renderer learns about every
      // installed plugin, not just those already running.
      const installedPlugins: {
        pluginId: string;
        access: readonly string[];
        renderer?: string;
      }[] = [];
      for (const plugin of this.enabledValidPlugins()) {
        const entry: {
          pluginId: string;
          access: readonly string[];
          renderer?: string;
        } = {
          pluginId: plugin.id,
          access: plugin.manifest.access,
        };
        if (plugin.manifest.renderer) {
          entry.renderer = plugin.manifest.renderer;
        }
        installedPlugins.push(entry);
      }

      return {
        activePlugins,
        announcedPlugins,
        pluginPaths,
        installedPlugins,
      };
    });
  }

  // Per-plugin + infrastructure teardown. Idempotent: returns early if
  // start() never ran so test cleanup can call shutdown unconditionally.
  async shutdown(): Promise<void> {
    if (!this.started) return;
    // Refuses new activations, so the in-flight set below can only shrink.
    this.shuttingDown = true;

    // An activation still in flight — including a failed one running its
    // deactivate() — must land in `active` (or fail) before the snapshot
    // below, or it is never torn down. Bounded so an activate() that never
    // settles cannot hang quit; one that settles later sees phase "dead".
    const inflight = Object.values(this.activating);
    if (inflight.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DEACTIVATE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    }

    this.activeSwept = true;
    const plugins = Object.values(this.active);
    log.info(`[plugins] shutting down ${plugins.length} active plugin(s)`);

    await Promise.allSettled(
      plugins.map((plugin) =>
        this.deactivate(plugin.manifest.id).catch((e) => {
          this.setErrored(plugin.manifest.id, (e as Error).message);
        })
      )
    );
    // Each is bounded by the deactivate timeout. Re-checked after every wait
    // because another activation can settle meanwhile; from the empty check
    // on, the sweeps below run without yielding.
    while (this.postSnapshotTeardowns.length > 0) {
      await Promise.allSettled(this.postSnapshotTeardowns.splice(0));
    }

    // Mark every known plugin as dead so no inbound traffic is accepted
    // after shutdown, including plugins that were only loaded (never
    // activated) and those that deactivate() just moved to "loaded".
    for (const id of Object.keys(this.phases)) {
      this.phases[id] = "dead";
    }

    // Quit ends the plugin's life, so a deactivate() that overran its timeout
    // no longer gets to keep its bridge.
    for (const [id, cleanup] of Object.entries(this.lateCleanups)) {
      delete this.lateCleanups[id];
      try {
        cleanup.dispose();
      } catch (e) {
        log.warn(`[${id}] late cleanup dispose threw: ${(e as Error).message}`);
      }
    }

    // Gates are authorization state derived from the manifest, valid for
    // the plugin's installed lifetime. Shutdown ends that lifetime — clear
    // them so nothing holds stale AccessGate references post-shutdown.
    for (const id of Object.keys(this.gates)) {
      delete this.gates[id];
    }

    // Registered-but-never-activated plugins hold a bridge from Phase A.
    // They have a gate (minted at load time) but no port and no channel
    // registrations — only the bridge needs disposing. Gates were already
    // cleared above. Do NOT route through deactivate(): it expects an
    // active plugin with a full teardown path.
    for (const [id, reg] of Object.entries(this.registered)) {
      try {
        reg.bridge.dispose();
      } catch (e) {
        log.warn(
          `[${id}] registered bridge dispose threw: ${(e as Error).message}`
        );
      }
      delete this.registered[id];
    }

    // fs watchers keep handles (and the event loop) alive past quit. The
    // coalescing flags belong to them, and with no watcher left to clear one
    // they are dead state, so they go at the same time.
    for (const id of Object.keys(this.devWatchers)) this.closeDevWatcher(id);
    for (const id of Object.keys(this.pendingReloads)) {
      delete this.pendingReloads[id];
    }

    this.hubSubscription?.dispose();
    this.hubSubscription = null;

    this.bridgeServer?.shutdown();
    this.hostCommandClient?.shutdown();
    this.mainStoreClient?.shutdown();
    this.dataMirror?.dispose();
    this.pluginChannel?.shutdown();
    this.eventForwarder.shutdown();
    this.eventBus.dispose();

    // Remove start()'s handlers so a re-init doesn't trip ipcMain.handle's
    // duplicate-registration guard. HOST_EVENT_EMIT and PLUGIN_ACTIVATED_ACK
    // are send-based, so removeAllListeners prevents accumulation across
    // re-init cycles.
    this.deps.ipcMain.removeHandler(ipcEvent.PLUGIN_GET_INITIAL_STATE);
    this.deps.ipcMain.removeHandler(ipcEvent.PLUGIN_REQUEST_PORT);
    this.deps.ipcMain.removeAllListeners(ipcEvent.HOST_EVENT_EMIT);
    this.deps.ipcMain.removeAllListeners(ipcEvent.PLUGIN_ACTIVATED_ACK);

    // Compare-and-swap so a re-init in flight on another instance doesn't
    // lose its pointer when an older instance shuts down.
    if (activeMainPluginRuntime === this) {
      setMainPluginRuntime(null);
    }
  }

  // Idempotent activation.
  async activate(pluginId: string): Promise<void> {
    // A disabled plugin must not be re-activatable from any caller — this is
    // the single choke point every wake path funnels through, including
    // disable()'s own teardown window.
    if (this.userDisabled[pluginId] || this.shuttingDown) return;

    // Serialize activate-after-deactivate: without this a fresh activation
    // interleaves mint/dispose with the old teardown.
    const pendingDeactivation = this.deactivating[pluginId];
    if (pendingDeactivation) {
      await pendingDeactivation;
      // shutdown() may have begun while this waited, and will not see an
      // activation that has not been published yet.
      if (this.shuttingDown) return;
    }

    if (this.active[pluginId]) return;
    const inflight = this.activating[pluginId];
    if (inflight) {
      await inflight;
      return;
    }

    const entry = this.validPlugins.find((p) => p.id === pluginId);
    if (!entry) return;

    // No Phase A record after a deactivate(), whose require.cache bust
    // invalidated it: load it again. A plugin whose Phase A or B failed is
    // errored and wakePlugin refuses it, so it never reaches this; the user
    // recovers it by disabling and re-enabling it, as enable() runs Phase A
    // itself.
    if (!this.registered[pluginId] && !this.loadPhaseA(entry)) {
      return;
    }

    // Bump the activation epoch so the renderer's ack can be matched to
    // this specific cycle. Stale acks from prior cycles are ignored.
    const epoch = (this.activationEpoch[pluginId] ?? 0) + 1;
    this.activationEpoch[pluginId] = epoch;

    // Published before the plugin's code runs: activate() can call into
    // another plugin synchronously, and a call back to this id must find the
    // in-flight entry (and wakePlugin's cycle check) rather than start a
    // second activation over this one.
    let adopt!: (run: Promise<void>) => void;
    const published = new Promise<void>((resolve) => {
      adopt = resolve;
    });
    // Rejections are surfaced by the `await run` below; this copy only
    // exists for coalescing callers.
    published.catch(() => {});
    this.activating[pluginId] = published;

    const run = (async () => {
      this.setPhase(pluginId, "activating");

      // Re-mint the access gate idempotently: the gate was first created at
      // Phase A (load time) so the plugin is addressable while dormant. We
      // re-mint here to pick up any manifest changes and to cover the edge
      // case where a plugin skipped Phase A. The Phase A bridge resolves
      // this gate lazily via the getGate accessor passed at registration.
      const gate = makeLoggingGate(pluginId, entry.manifest.access);
      this.gates[pluginId] = gate;

      // Announce access grants to the renderer BEFORE activatePlugin.
      // The plugin's activate() may await data.get(), which needs the
      // renderer's gate registered and acked while activation is in flight.
      // Announcing early keeps the readiness barrier deadlock-free.
      this.broadcast(ipcEvent.PLUGIN_ACCESS_ANNOUNCE, {
        pluginId: entry.manifest.id,
        access: entry.manifest.access,
        epoch,
      });

      const result = await activatePlugin({
        registered: this.registered[pluginId],
        pluginDataRoot: pluginDataRoot(),
        createChannelForPlugin: this.pluginChannel?.createChannelForPlugin,
        dataRegistry: this.dataRegistry ?? undefined,
        dataMirror: this.dataMirror ?? undefined,
        wakePlugin: (targetId, callerId) => this.wakePlugin(targetId, callerId),
        dispatcher: this.dispatcher,
      });

      if (!result.ok) {
        // Phase reverts to loaded (not dead): the errored flag plus
        // getTargetInfo.errored already prevent re-use, and a retry must
        // remain possible. The gate survives: it is authorization state
        // derived from the manifest, valid for the plugin's installed
        // lifetime. Liveness is governed solely by phases. A deactivate()
        // still running past its timeout holds the phase at deactivating.
        if (result.lateCleanup) {
          this.trackLateCleanup(pluginId, result.lateCleanup);
        } else {
          this.setPhase(pluginId, "loaded");
        }
        this.mainStoreClient?.resetPluginReady(pluginId);
        // Tell the renderer to drop the gate it built on
        // PLUGIN_ACCESS_ANNOUNCE.
        this.broadcast(ipcEvent.PLUGIN_DEACTIVATED, { pluginId });

        // activate() may have registered domains, event subscriptions, and
        // started foreign calls before throwing. The loader has already run
        // the plugin's deactivate() (bridge disposal is deferred if it
        // overran); notifyInflight + notifySubscribersEnd + dispose clean up
        // the channel registries so nothing leaks from a failed activation.
        this.pluginChannel?.notifyInflight(pluginId);
        this.pluginChannel?.notifySubscribersEnd(pluginId);
        this.pluginChannel?.disposePlugin(pluginId);

        // The Phase A record holds a now-disposed bridge. Delete it so a
        // retry runs a fresh Phase A (loadAndRegisterPlugin) instead of
        // reusing the stale record and failing with "bridge has been
        // disposed".
        delete this.registered[pluginId];

        const msg = `${result.error.kind}: ${result.error.message}`;
        log.error(`[${pluginId}] activation failed — ${msg}`);
        this.setErrored(pluginId, msg);
        return;
      }

      // shutdown() stopped waiting for this activation and has already
      // snapshotted `active`; nothing else would tear the plugin down, so an
      // overrun is not given time to settle either.
      if (this.activeSwept) {
        this.postSnapshotTeardowns.push(
          deactivatePluginBackend({
            plugin: result.plugin,
            dispatcher: this.dispatcher,
            timeoutMs: DEACTIVATE_TIMEOUT_MS,
          }).then((late) => late?.dispose())
        );
        return;
      }

      this.active[pluginId] = result.plugin;
      this.setPhase(pluginId, "active");
      this.setErrored(pluginId, null);

      // Broadcast so the renderer-side registry middleware can construct its
      // per-plugin bridge from the access grants.
      //
      // The transport port is NOT dispatched here — the renderer requests it
      // via PLUGIN_REQUEST_PORT after PLUGIN_ACTIVATED lands. Pushing it from
      // main during init would race the preload load and the transferable
      // would be dropped.
      this.broadcast(ipcEvent.PLUGIN_ACTIVATED, {
        pluginId: entry.manifest.id,
        version: entry.manifest.version,
        source: entry.source,
        access: entry.manifest.access,
        trust: entry.manifest.trust,
        epoch,
      });
    })();

    adopt(run);
    try {
      await run;
    } finally {
      if (this.activating[pluginId] === published) {
        delete this.activating[pluginId];
      }
    }
  }

  // Single-plugin deactivation. Ordering below is load-bearing.
  async deactivate(
    pluginId: string,
    reason?: DeactivationReason
  ): Promise<void> {
    // Coalesce with an in-flight deactivation for the same plugin.
    const pendingDeactivation = this.deactivating[pluginId];
    if (pendingDeactivation) {
      await pendingDeactivation;
      return;
    }

    const plugin = this.active[pluginId];
    if (!plugin) {
      // An in-flight activation holds the gate and has already broadcast
      // PLUGIN_ACCESS_ANNOUNCE. Deleting the gate mid-load would cause
      // getGate-null failures in channel traffic; returning early would
      // leave a half-built plugin alive. Await the inflight promise so
      // the activation settles (success or failure), then re-dispatch:
      // if it succeeded we tear down normally; if it failed the load-
      // failure path already cleaned up and the re-dispatch is a no-op.
      const inflight = this.activating[pluginId];
      if (!inflight) return;
      await inflight;
      return this.deactivate(pluginId, reason);
    }

    // Set BEFORE the IIFE so the phase is visible to any synchronous
    // observer before the teardown's own synchronous prologue runs.
    this.setPhase(pluginId, "deactivating");

    const teardown = (async () => {
      // Inbound event subscriptions and command registrations are
      // disposed before deactivate(). disposeBridgeForPlugin tears down the
      // renderer bridge handle, stopping new inbound traffic from renderers.
      this.bridgeServer?.disposeBridgeForPlugin(pluginId);

      // In-flight arm: abort active calls, notify-then-abort
      // foreign executions, reject/drop in-flight data-gets. Runs BEFORE
      // deactivate() so consumers receive clean terminal frames while the
      // registry is still alive.
      this.pluginChannel?.notifyInflight(pluginId);

      // deactivatePluginBackend: dispatcher dispose → deactivate()
      // → bridge dispose → cache bust. deactivate() runs with the port
      // OPEN, gate ALIVE, domains ALIVE, and dataRegistry ALIVE — so
      // outbound calls (log, commands.call, data writes) succeed from
      // inside deactivate(). Errors are logged and swallowed inside.
      const late = await deactivatePluginBackend({
        plugin,
        dispatcher: this.dispatcher,
        timeoutMs: DEACTIVATE_TIMEOUT_MS,
      });

      // Subscriber arm: emit data-sub-end to every subscriber of
      // keys owned by this plugin. Sequenced AFTER deactivate() so a final
      // data write from inside deactivate() still reaches subscribers
      // but BEFORE dataRegistry.disposePlugin so the registry
      // listeners are still alive when the signal fires.
      this.pluginChannel?.notifySubscribersEnd(pluginId);

      // PLUGIN_DEACTIVATED is broadcast AFTER deactivate() settles. The
      // renderer's handler (RendererPluginRuntime.ts ~:565) synchronously
      // tears down the renderer-side data registry, per-plugin data store,
      // and contribution registry for this plugin. Broadcasting before
      // deactivate() would destroy those renderer-side stores while
      // deactivate() is still in flight — a data write from inside
      // deactivate() would have nowhere to land, breaking outbound calls from inside deactivate().
      // Post-await, deactivate() has finished and the renderer can safely
      // tear down.
      // reason: "reload" tells the renderer to keep the contributions for the
      // re-mount; absent for every other teardown.
      this.broadcast(ipcEvent.PLUGIN_DEACTIVATED, {
        pluginId,
        ...(reason ? { reason } : {}),
      });

      this.mainStoreClient?.resetPluginReady(pluginId);

      // Port closes after the broadcast so the renderer observes
      // PLUGIN_DEACTIVATED (which arrives via wc.send, not the port)
      // before the port-close event. Post-close postMessage on either
      // end is a no-op.
      this.disposePort(pluginId);

      // The gate is NOT deleted here: it is authorization state derived
      // from the manifest, valid for the plugin's installed lifetime.
      // Liveness is governed solely by phases — a deactivated plugin
      // reverts to "loaded" and can be woken by an inbound data-get.

      // Dispose phase: dataRegistry.disposePlugin, clear domains, event
      // handlers, foreign subscriptions. Sequenced after deactivate() so
      // the plugin's own data handles and domains are alive during teardown.
      this.pluginChannel?.disposePlugin(pluginId);

      this.mainStoreClient?.disposeDataForPlugin(pluginId);
      return late;
    })();

    this.deactivating[pluginId] = teardown;
    let late: LateCleanup | null = null;
    try {
      late = await teardown;
    } finally {
      // Delete lives in finally: teardown may partially fail, but the
      // plugin must still end not-active so reactivation is possible.
      // A leaked `active` entry for a half-torn-down plugin is worse
      // than allowing a retry.
      delete this.active[pluginId];
      delete this.deactivating[pluginId];
      // deactivatePluginBackend calls bustPluginCache, which invalidates
      // the plugin's modules in require.cache. The stored RegisteredPlugin
      // holds references to the now-stale module, so a re-activation must
      // run a fresh Phase A.
      delete this.registered[pluginId];
      if (late) {
        this.trackLateCleanup(pluginId, late);
      } else {
        this.setPhase(pluginId, "loaded");
      }
    }
  }

  // An overrunning deactivate() still owns the old module instance and its
  // bridge. Until it settles the plugin stays "deactivating": inbound traffic
  // is refused, wakePlugin refuses, and loadPhaseA will not require a second
  // instance beside it. Covers normal teardown and failed activation alike.
  private trackLateCleanup(pluginId: string, cleanup: LateCleanup): void {
    this.setPhase(pluginId, "deactivating");
    this.lateCleanups[pluginId] = cleanup;
    void cleanup.settled.then(() => {
      if (this.lateCleanups[pluginId] !== cleanup) return;
      delete this.lateCleanups[pluginId];
      // retire() and disable() drop the phase, and shutdown marks it dead;
      // only a plugin still parked here returns to the dormant state.
      if (this.phases[pluginId] !== "deactivating") return;
      this.setPhase(pluginId, "loaded");
      this.broadcastChanged();
    });
  }

  // Create (or recycle) the per-plugin MessageChannelMain pair, store port1
  // on the runtime, and transfer port2 to the target webContents. Requested
  // via PLUGIN_REQUEST_PORT to avoid the race where main pushes a port before
  // the renderer has loaded its preload listener. Idempotent: an existing
  // port1 (e.g. renderer reload) is closed and a fresh pair created.
  dispatchPort(pluginId: string, target: Electron.WebContents): void {
    const existing = this.ports[pluginId];
    if (existing) {
      try {
        existing.close();
      } catch {
        // intentionally empty
      }
      delete this.ports[pluginId];
    }

    let channel: Electron.MessageChannelMain;
    try {
      channel = new MessageChannelMain();
    } catch (err) {
      log.warn(
        `[plugins/transport] ${pluginId} port creation failed (${(err as Error).message}); renderer will fall back to broadcast IPC`
      );
      return;
    }

    if (target.isDestroyed()) {
      try {
        channel.port1.close();
        channel.port2.close();
      } catch {
        // intentionally empty
      }
      return;
    }

    this.ports[pluginId] = channel.port1;

    // When the remote holding port2 disconnects (e.g. the plugin page is
    // torn down during a tab re-mount), port1's 'close' fires. Drop the slot
    // so subsequent emits route via broadcastToRenderers, not a dead port.
    const onPortClose = (): void => {
      if (this.ports[pluginId] !== channel.port1) return;
      delete this.ports[pluginId];
    };
    channel.port1.on("close", onPortClose);

    try {
      target.postMessage(ipcEvent.PLUGIN_PORT, { pluginId }, [channel.port2]);
    } catch (err) {
      delete this.ports[pluginId];
      try {
        channel.port1.off("close", onPortClose);
      } catch {
        // intentionally empty
      }
      try {
        channel.port1.close();
        channel.port2.close();
      } catch {
        // intentionally empty
      }
      log.warn(
        `[plugins/transport] ${pluginId} port handoff failed (${(err as Error).message}); renderer will fall back to broadcast IPC`
      );
    }
  }

  // Close port1 (port2 lives in the renderer) and clear the slot. Called
  // AFTER PLUGIN_DEACTIVATED so the renderer processes the deactivation
  // broadcast (which rides wc.send, not the port) before the port closes.
  disposePort(pluginId: string): void {
    const port = this.ports[pluginId];
    if (!port) return;
    delete this.ports[pluginId];
    try {
      port.close();
    } catch (err) {
      log.warn(
        `[plugins/transport] ${pluginId} port.close() threw: ${(err as Error).message}`
      );
    }
  }

  // Fan out a lifecycle broadcast to every currently-connected renderer.
  // During app quit, Electron may dispose the render frame before the
  // WebContents object itself is destroyed, so `isDestroyed()` alone is
  // insufficient — `send()` can still throw "Render frame was disposed".
  // The narrow catch below swallows only that specific failure; any other
  // send error (genuinely broken IPC to a live frame) re-throws.
  broadcast(channel: string, payload: unknown): void {
    for (const wc of this.deps.getWebContents()) {
      if (wc.isDestroyed()) continue;
      try {
        wc.send(channel, payload);
      } catch (err) {
        if (isDisposedFrameError(err)) continue;
        throw err;
      }
    }
  }

  // Returns the access gate for a plugin, or null when no gate has been
  // minted. The gate is authorization-only — its presence does NOT imply
  // liveness. Use getPhase() for liveness checks.
  //
  // disable() already deletes the gate; the explicit check keeps the refusal
  // true even if a future path re-mints one behind a disable.
  getGate(pluginId: string): AccessGate | null {
    if (this.userDisabled[pluginId]) return null;
    return this.gates[pluginId] ?? null;
  }

  // Returns the lifecycle phase for a plugin, or undefined when the plugin
  // is unknown (never installed / never passed Phase A).
  getPhase(pluginId: string): PluginPhase | undefined {
    return this.phases[pluginId];
  }

  // Returns the manifest for any installed (discovered + engine-valid)
  // plugin, regardless of activation state. Used by the renderer bridge
  // to resolve identity without coupling to `this.active`.
  // A disabled plugin reports as unknown so resolveAddressable in
  // rendererBridgeServer refuses it exactly as it refuses an unknown id.
  //
  // Index lookup, not a scan: every renderer bridge message resolves identity
  // through here.
  getInstalledManifest(pluginId: string): PluginManifest | undefined {
    if (this.userDisabled[pluginId]) return undefined;
    return this.validPluginIndex[pluginId]?.manifest;
  }

  // Attempts to activate a dormant plugin on demand (wake-on-call).
  // Returns true only if the plugin is live in `active` after the attempt.
  // Shares the existing `activating` inflight map so concurrent callers
  // coalesce onto a single activation promise.
  //
  // callerId is the backend issuing the wake, when there is one. If that
  // backend is itself mid-activation or mid-teardown, the wake is recorded
  // as a wait-for edge, and a wake that would close a cycle rejects with the
  // chain instead of awaiting a promise that can never settle.
  async wakePlugin(pluginId: string, callerId?: string): Promise<boolean> {
    if (this.userDisabled[pluginId]) return false;
    const entry = this.validPlugins.find((p) => p.id === pluginId);
    if (!entry) return false;
    if (this.erroredPlugins[pluginId]) return false;
    if (!entry.manifest.main) return false;
    if (this.lateCleanups[pluginId]) return false;

    if (
      callerId === undefined ||
      (!this.activating[callerId] && !this.deactivating[callerId])
    ) {
      await this.activate(pluginId);
      // activate() swallows load failures — verify actual liveness
      return !!this.active[pluginId];
    }

    const cycle = this.findWaitCycle(pluginId, callerId);
    if (cycle) {
      const chain = cycle.join(" -> ");
      log.warn(
        `[plugins] refusing to wake ${pluginId} for ${callerId}: activation cycle ${chain}`
      );
      throw new Error(`activation cycle: ${chain}`);
    }

    const edges = (this.waitingOn[callerId] ??= Object.create(null) as Record<
      string,
      number
    >);
    edges[pluginId] = (edges[pluginId] ?? 0) + 1;
    try {
      await this.activate(pluginId);
    } finally {
      edges[pluginId] -= 1;
      if (edges[pluginId] === 0) delete edges[pluginId];
    }
    return !!this.active[pluginId];
  }

  // Returns target -> ... -> caller -> target when the target's in-flight
  // activation or teardown is waiting, directly or through other wakes, on
  // the caller; null when the wake can complete.
  private findWaitCycle(target: string, caller: string): string[] | null {
    if (!this.activating[target] && !this.deactivating[target]) return null;
    const visited: Record<string, true> = Object.create(null);
    const pathTo = (node: string): string[] | null => {
      if (node === caller) return [node];
      if (visited[node]) return null;
      visited[node] = true;
      for (const next of Object.keys(this.waitingOn[node] ?? {})) {
        const rest = pathTo(next);
        if (rest) return [node, ...rest];
      }
      return null;
    };
    const path = pathTo(target);
    return path ? [...path, target] : null;
  }

  // Lightweight probe for cross-plugin call pipeline pre-checks. A disabled
  // plugin reports as non-existent, so the caller is told "unknown plugin"
  // rather than having its call parked behind a wake that never happens.
  getTargetInfo(pluginId: string): {
    exists: boolean;
    errored: boolean;
    hasBackend: boolean;
  } {
    if (this.userDisabled[pluginId]) {
      return { exists: false, errored: false, hasBackend: false };
    }
    const entry = this.validPlugins.find((p) => p.id === pluginId);
    if (!entry) return { exists: false, errored: false, hasBackend: false };
    return {
      exists: true,
      errored: !!this.erroredPlugins[pluginId],
      hasBackend: !!entry.manifest.main,
    };
  }

  // ---------------------------------------------------------------------
  // Plugin management surface (PLUGIN_MGMT_* IPC). Every mutator ends with
  // a full-snapshot broadcast; failures throw and the IPC layer forwards
  // the message to the renderer as an invoke rejection.
  // ---------------------------------------------------------------------

  // Every registry row — disabled, errored and missing-on-disk included.
  // Built from the registry rather than validPlugins so a plugin whose folder
  // disappeared still appears, with an explanatory error.
  listRecords(): PluginRecord[] {
    return getAll().map((row) => {
      const record: PluginRecord = {
        id: row.id,
        version: row.version,
        source: row.source,
        userDisabled: row.userDisabled,
        phase: this.phases[row.id] ?? null,
        hasReadme: existsSync(path.join(row.path, "README.md")),
        needsRestart: this.needsRestart(row.id),
      };
      if (row.manifest.description !== undefined) {
        record.description = row.manifest.description;
      }
      // In-memory errored state wins: it is the live view of this run. A
      // duplicate-id refusal ranks below the winner's own failure, which is
      // the more urgent reason the plugin may not be running.
      const error =
        this.erroredPlugins[row.id] ??
        this.rendererErrors[row.id] ??
        row.error ??
        this.duplicateIdErrors[row.id] ??
        (row.enabled ? undefined : "Plugin was not discovered at startup");
      if (error !== undefined) record.error = error;
      return record;
    });
  }

  // Markdown of the plugin's README, or null when it ships none. The path is
  // derived from the registry row, never from the caller-supplied id, so a
  // crafted id cannot read outside an installed plugin's own directory. The
  // file is plugin-controlled, so its size is checked before it is read on
  // the main thread.
  readReadme(pluginId: string): string | null {
    const row = getById(pluginId);
    if (!row) return null;
    const readmePath = path.join(row.path, "README.md");
    if (!existsSync(readmePath)) return null;
    if (statSync(readmePath).size > README_MAX_BYTES) {
      throw new Error("README is too large to display (limit 1 MB)");
    }
    try {
      return readFileSync(readmePath, "utf8");
    } catch (e) {
      log.warn(
        `[plugins] ${pluginId} README read failed: ${(e as Error).message}`
      );
      return null;
    }
  }

  // The path is the registry row's, never derived from the caller-supplied id,
  // so a crafted id cannot reveal anything but an installed plugin's folder.
  // Bundled and dev plugins are revealable too: showing a folder is read-only.
  // openPath on a file would launch it, so a non-directory row is refused.
  async revealPluginFolder(pluginId: string): Promise<void> {
    const row = getById(pluginId);
    if (!row || !isDirectory(row.path)) {
      throw new Error("Plugin folder not found");
    }
    const failure = await shell.openPath(row.path);
    if (failure) throw new Error(failure);
  }

  // Switch a plugin off: tear it down and persist the choice so boot skips
  // it. Disabled means not wake-able — see the userDisabled field.
  async disable(pluginId: string): Promise<void> {
    const entry = this.validPlugins.find((p) => p.id === pluginId);
    if (!entry) throw new Error(`Plugin "${pluginId}" is not installed`);
    if (this.userDisabled[pluginId]) {
      this.broadcastChanged();
      return;
    }

    // Set BEFORE the teardown awaits: a wake arriving mid-teardown must be
    // refused, or the plugin would re-activate behind the disable.
    this.userDisabled[pluginId] = true;

    await this.tearDownForRemoval(pluginId);

    // A dormant-but-loaded plugin never went through deactivate(), so its
    // Phase A record, gate and phase are dropped here. deactivate()
    // deliberately keeps the gate (authorization state for the plugin's
    // installed lifetime); a disable ends that lifetime, so it goes.
    delete this.gates[pluginId];
    delete this.phases[pluginId];
    delete this.rendererErrors[pluginId];
    this.unloadRegistrations(pluginId);

    setUserDisabled(pluginId, true);
    this.broadcastChanged();
  }

  // Deactivate if running, and in every case tell the renderer to drop the
  // plugin's register()-time contributions. deactivate() only broadcasts
  // PLUGIN_DEACTIVATED for an active plugin, but a dormant one (loaded at
  // boot, never woken) still has tabs, pages and slots registered in the
  // renderer, which would otherwise survive as dead UI. Idempotent per
  // session: nothing is sent for an id the renderer has already been told
  // about and that has not been loaded since.
  private async tearDownForRemoval(
    pluginId: string,
    reason?: DeactivationReason
  ): Promise<void> {
    const wasLoaded = this.phases[pluginId] !== undefined;
    const entry = this.validPlugins.find((p) => p.id === pluginId);
    if (this.active[pluginId] || this.activating[pluginId]) {
      await this.deactivate(pluginId, reason);
    } else if (wasLoaded || this.rendererLive[pluginId]) {
      this.broadcast(ipcEvent.PLUGIN_DEACTIVATED, {
        pluginId,
        ...(reason ? { reason } : {}),
      });
    }
    // After PLUGIN_DEACTIVATED, under the same idempotency guard: the
    // renderer disposes register()-time contributions on that broadcast, and
    // this one additionally drops the imported entry module.
    if (
      entry?.manifest.renderer &&
      (wasLoaded || this.rendererLive[pluginId])
    ) {
      this.broadcast(ipcEvent.PLUGIN_RENDERER_ENTRY, {
        pluginId,
        action: "unload",
        generation: this.rendererGeneration[pluginId] ?? 0,
      } satisfies PluginRendererEntryPayload);
    }
    delete this.rendererLive[pluginId];
  }

  // A loaded plugin whose renderer entry declares contributions that are not
  // live in the renderer can only get them back by restarting the app.
  private needsRestart(pluginId: string): boolean {
    if (this.phases[pluginId] === undefined) return false;
    const entry = this.validPlugins.find((p) => p.id === pluginId);
    return !!entry?.manifest.renderer && !this.rendererLive[pluginId];
  }

  // Switch a plugin back on: Phase A now, Phase B if it has a backend.
  async enable(pluginId: string): Promise<void> {
    const entry = this.validPlugins.find((p) => p.id === pluginId);
    if (!entry) throw new Error(`Plugin "${pluginId}" is not installed`);
    if (!this.userDisabled[pluginId]) {
      this.broadcastChanged();
      return;
    }
    if (this.lateCleanups[pluginId]) {
      throw new Error(
        `Plugin "${pluginId}" is still shutting down; try again once its deactivate() finishes`
      );
    }

    delete this.userDisabled[pluginId];
    setUserDisabled(pluginId, false);

    const loaded = this.loadPhaseA(entry);
    if (loaded && entry.manifest.main) {
      await this.activate(pluginId);
    }

    // Always a "load": disable told the renderer to drop the entry and
    // cleared rendererLive. Only once activation reached "active", for the
    // reason in mount().
    if (
      loaded &&
      this.active[pluginId] &&
      entry.manifest.renderer &&
      !this.rendererLive[pluginId]
    ) {
      this.pushRendererEntry(entry, "load");
    }

    this.broadcastChanged();
  }

  // Unload a plugin and forget it, without touching the registry or disk. The
  // cache bust is unconditional: a dormant plugin never reached deactivate(),
  // the other place it happens, and would otherwise keep a stale module across
  // a reload. The dev watcher goes with the entry it was armed for.
  async retire(
    pluginId: string,
    options: { reason?: DeactivationReason } = {}
  ): Promise<void> {
    // Refuse wakes for the duration so teardown cannot race a re-activation
    // triggered by in-flight channel traffic.
    this.userDisabled[pluginId] = true;
    try {
      await this.tearDownForRemoval(pluginId, options.reason);
      this.unloadRegistrations(pluginId);
      delete this.gates[pluginId];
      delete this.phases[pluginId];
      delete this.erroredPlugins[pluginId];
      delete this.rendererErrors[pluginId];
      // A reload remounts the same winner, so the refused copy still stands.
      if (options.reason !== "reload") delete this.duplicateIdErrors[pluginId];
      // activationEpoch is deliberately kept: the renderer tells a reloaded
      // instance from the retired one by epoch, so it must never go backwards.
      this.closeDevWatcher(pluginId);
      const pluginPath = this.pluginPathIndex[pluginId];
      if (pluginPath) bustPluginCache(pluginPath);
      this.removeValidPlugin(pluginId);
    } finally {
      delete this.userDisabled[pluginId];
    }
  }

  // Bundled and dev plugins are not ours to delete: one ships inside the app,
  // the other lives wherever the developer pointed --plugin-dev-path.
  //
  // Only the plugin's own folder goes. Its data directory lives under
  // userData/plugin-data and is deliberately kept, so a reinstall picks the
  // plugin's state back up.
  async uninstall(pluginId: string): Promise<void> {
    const row = getById(pluginId);
    if (!row) throw new Error(`Plugin "${pluginId}" is not installed`);
    if (row.source !== "user") {
      const what =
        row.source === "bundled" ? "bundled with the app" : "a dev plugin";
      throw new Error(
        `Only user-installed plugins can be uninstalled; "${pluginId}" is ${what}`
      );
    }

    // Resolved before retire(): a row we refuse to delete must leave the
    // plugin exactly as it was, not deactivated with its files still on disk.
    const { target, scopeDir, root, expected } = await this.resolveDeletableDir(
      pluginId,
      row.path
    );

    await this.retire(pluginId);

    // retire() ran the plugin's own teardown code, so the folder is re-resolved
    // before deletion. This narrows the window rather than closing it; the
    // residual race grants nothing an in-process plugin could not do directly.
    // Reconciled against the same root resolved pre-retire, not a raw
    // equality on two independently resolved strings: the first resolution
    // and this one can land on different spellings of the same real folder.
    if (target) {
      const current = await realpathOrNull(row.path);
      if (
        current &&
        !(await isReconciledPathEqual(
          userRoot(),
          root,
          expected,
          row.path,
          current
        ))
      ) {
        this.broadcastChanged();
        throw new Error(
          `Refusing to delete "${row.path}": the plugin folder changed during removal`
        );
      }
      if (current) rmSync(current, { recursive: true, force: true });
    }
    this.removeScopeDirIfEmpty(scopeDir);

    deletePlugin(pluginId);
    this.broadcastChanged();
  }

  // Mount a directory a caller has already validated: the installer's final
  // location inside the plugins root, or the realpath the link flow resolved.
  // This method never builds a path of its own.
  async installFromDirectory(
    dir: string,
    source: "user" | "dev"
  ): Promise<void> {
    const parse = parseManifest(dir, source);
    if (!parse.ok) throw new Error(describeManifestError(parse.error));
    const manifest = parse.manifest;

    const engine = validateEngine(getHostVersion(), manifest.enginesLore);
    if (!engine.ok) throw new Error(describeValidationFailure(engine));

    const rendererWasLive = !!this.rendererLive[manifest.id];

    // Defensive: the installer normally retires the old copy before moving
    // the new one in, but a stale entry here would keep the previous
    // module alive in require.cache.
    if (this.validPlugins.some((p) => p.id === manifest.id)) {
      await this.retire(manifest.id);
    }

    await this.mount(
      { id: manifest.id, manifest, source, path: dir },
      { keepUserDisabled: false, rendererWasLive }
    );
  }

  // Nothing is copied and the folder stays put, so unlinking must not delete
  // it. Relinking repoints an id, but only over an existing dev row: retiring
  // a zip-installed or bundled copy of the same id would hide what is running.
  async linkDevDirectory(dir: string): Promise<PluginMgmtLinkDevResult> {
    const parse = parseManifest(dir, "dev");
    if (!parse.ok) throw new Error(describeManifestError(parse.error));
    const manifest = parse.manifest;

    const engine = validateEngine(getHostVersion(), manifest.enginesLore);
    if (!engine.ok) throw new Error(describeValidationFailure(engine));

    const row = getById(manifest.id);
    if (row && row.source !== "dev") {
      const what =
        row.source === "bundled"
          ? "bundled with the app"
          : "installed from a zip";
      throw new Error(
        `Plugin "${manifest.id}" is already installed (${what}); uninstall it first`
      );
    }

    const rendererWasLive = !!this.rendererLive[manifest.id];

    // The queue can hold this call behind other operations, and the folder can
    // be swapped in that window. Re-checking narrows it rather than closing it.
    // It runs before the retire below so a refusal leaves whatever was linked
    // under this id exactly as it was.
    await assertLinkableDir(dir, this);
    const recheck = parseManifest(dir, "dev");
    if (!recheck.ok || recheck.manifest.id !== manifest.id) {
      throw new Error(FOLDER_CHANGED);
    }
    // The mount gets the manifest just re-read, so its entry files and engine
    // range are re-checked rather than inheriting the first parse's verdict;
    // built-output first, as in the picker, so both report the same error.
    const current = recheck.manifest;
    assertBuiltOutput(dir, current);
    const currentEngine = validateEngine(getHostVersion(), current.enginesLore);
    if (!currentEngine.ok) {
      throw new Error(describeValidationFailure(currentEngine));
    }

    if (row || this.validPlugins.some((p) => p.id === manifest.id)) {
      await this.retire(manifest.id);
    }

    await this.mount(
      { id: current.id, manifest: current, source: "dev", path: dir },
      { keepUserDisabled: false, rendererWasLive }
    );

    return { status: "linked", pluginId: current.id };
  }

  // The folder is the developer's, so nothing on disk is touched — only the
  // row, the in-memory entry and the watcher go.
  async unlinkDev(pluginId: string): Promise<void> {
    const row = getById(pluginId);
    if (!row) throw new Error(`Plugin "${pluginId}" is not installed`);
    if (row.source !== "dev") {
      const what =
        row.source === "bundled"
          ? "bundled with the app"
          : "a user-installed plugin";
      throw new Error(
        `Only linked dev plugins can be unlinked; "${pluginId}" is ${what}`
      );
    }

    await this.retire(pluginId);
    deletePlugin(pluginId);
    this.broadcastChanged();
  }

  // The tail shared by install, link and reload: anything added here happens
  // on all three paths.
  private async mount(
    entry: ValidPlugin,
    options: { keepUserDisabled: boolean; rendererWasLive: boolean }
  ): Promise<void> {
    // One live plugin per id: every caller retires the previous holder first,
    // so a hit here is a caller bug. Refused before the row is touched, or the
    // running copy's row would be repointed at a folder that never loads.
    if (this.validPlugins.some((p) => p.id === entry.id)) {
      throw new Error(
        `Plugin "${entry.id}" is already loaded from ${this.pluginPathIndex[entry.id]}; remove it first`
      );
    }
    upsertPlugin({
      id: entry.id,
      source: entry.source,
      path: entry.path,
      manifest: entry.manifest,
      enabled: true,
      error: null,
    });
    if (!options.keepUserDisabled) {
      // Installing is an explicit intent to use the plugin, so it clears any
      // disable left over from a previous install of the same id.
      setUserDisabled(entry.id, false);
      delete this.userDisabled[entry.id];
    }

    this.addValidPlugin(entry);
    this.armDevWatcher(entry);

    const loaded = !this.userDisabled[entry.id] && this.loadPhaseA(entry);
    if (loaded && entry.manifest.main) {
      await this.activate(entry.id);
    }

    // After activation has settled, never before: the entry carries no access
    // grants of its own and would otherwise register against a gate the
    // renderer has not built yet. A failed Phase B already broadcast
    // PLUGIN_DEACTIVATED, dropping that gate, so nothing is pushed for it.
    if (
      loaded &&
      this.active[entry.id] &&
      entry.manifest.renderer &&
      !this.rendererLive[entry.id]
    ) {
      this.pushRendererEntry(
        entry,
        options.rendererWasLive ? "reload" : "load"
      );
    }

    this.broadcastChanged();
  }

  // Imports (or re-imports) the entry under a fresh generation. rendererLive
  // is not set here: it flips only on the renderer's ack for this generation.
  private pushRendererEntry(
    entry: ValidPlugin,
    action: "load" | "reload"
  ): void {
    const generation = (this.rendererGeneration[entry.id] ?? 0) + 1;
    this.rendererGeneration[entry.id] = generation;
    this.broadcast(ipcEvent.PLUGIN_RENDERER_ENTRY, {
      pluginId: entry.id,
      action,
      renderer: entry.manifest.renderer,
      pluginPath: entry.path,
      generation,
    } satisfies PluginRendererEntryPayload);
  }

  // Location, manifest, engine range, id and built output are judged before
  // retire(), which busts require.cache and drops the entry, leaving no way
  // back to the copy that was running. The link-time checks are repeated here,
  // or a folder swapped or cleaned after linking would be mounted unchecked.
  async reload(pluginId: string): Promise<void> {
    const row = getById(pluginId);
    if (!row) throw new Error(`Plugin "${pluginId}" is not installed`);

    // markErrored, not setErrored: the in-memory mirror is what wakePlugin and
    // getTargetInfo consult, so mirroring this would make the still-running
    // plugin look un-wakeable. The row carries the message to the UI instead.
    const refuse = (message: string): void => {
      log.warn(`[plugins] reload of ${pluginId} refused: ${message}`);
      markErrored(pluginId, message);
      this.broadcastChanged();
    };

    // Only dev rows: assertLinkableDir refuses anything inside the plugins root
    // or the app bundle, which is exactly where user and bundled rows live, and
    // reload is reachable only through the dev watcher.
    if (row.source === "dev") {
      try {
        await assertLinkableDir(row.path, this);
      } catch (e) {
        refuse((e as Error).message);
        return;
      }
    }

    const parse = parseManifest(row.path, row.source);
    if (!parse.ok) {
      refuse(describeManifestError(parse.error));
      return;
    }
    const manifest = parse.manifest;

    const engine = validateEngine(getHostVersion(), manifest.enginesLore);
    if (!engine.ok) {
      refuse(describeValidationFailure(engine));
      return;
    }

    // A renamed package would otherwise be mounted under the old row's id,
    // leaving one folder claiming two ids.
    if (manifest.id !== pluginId) {
      refuse(
        `Plugin id changed from "${pluginId}" to "${manifest.id}"; relink the folder`
      );
      return;
    }

    try {
      assertBuiltOutput(row.path, manifest);
    } catch (e) {
      refuse((e as Error).message);
      return;
    }

    const wasDisabled = !!this.userDisabled[pluginId];
    const rendererWasLive = !!this.rendererLive[pluginId];
    await this.retire(pluginId, { reason: "reload" });
    // retire()'s finally clears the refuse-wakes flag it set, and with it the
    // user's own disable choice; mount must see it again.
    if (wasDisabled) this.userDisabled[pluginId] = true;

    await this.mount(
      { id: pluginId, manifest, source: row.source, path: row.path },
      { keepUserDisabled: true, rendererWasLive }
    );
  }

  // The main tier is left untouched; the record's error explains why the
  // plugin's UI is missing. Persisted to the row too, so the screen shows it
  // without this runtime, unless a main-tier error already owns that column.
  recordRendererError(
    pluginId: string,
    stage: PluginRendererErrorStage,
    message: string
  ): void {
    const text = `Renderer failed to load (${stage}): ${message}`;
    this.rendererErrors[pluginId] = text;
    if (!this.erroredPlugins[pluginId]) markErrored(pluginId, text);
    this.broadcastChanged();
  }

  // Only the generation this runtime last pushed counts: an ack from a
  // superseded push would re-arm liveness for a replaced entry.
  markRendererLive(pluginId: string, generation: number): void {
    if (generation !== this.rendererGeneration[pluginId]) {
      log.debug(
        `[plugins] renderer-entry ack ignored for ${pluginId}: generation=${generation} current=${this.rendererGeneration[pluginId]}`
      );
      return;
    }
    this.rendererLive[pluginId] = true;
    delete this.rendererErrors[pluginId];
    // recordRendererError persisted the message to the row, so clearing only
    // the mirror would leave stale text in listRecords' row fallback.
    if (!this.erroredPlugins[pluginId]) markErrored(pluginId, null);
    this.broadcastChanged();
  }

  private broadcastChanged(): void {
    this.broadcast(ipcEvent.PLUGIN_MGMT_CHANGED, this.listRecords());
  }

  // Install progress for the renderer's install UI. Correlated by the
  // renderer-minted installId in the payload; main attaches no meaning to it.
  broadcastInstallProgress(payload: PluginMgmtInstallProgressPayload): void {
    this.broadcast(ipcEvent.PLUGIN_MGMT_INSTALL_PROGRESS, payload);
  }

  // Drop a plugin's Phase A record and its channel + data registrations.
  // deactivate() already does all of this for an active plugin, but a
  // dormant-but-loaded one still holds a live Phase A bridge — leaving it
  // registered would keep dispatching host events into a switched-off
  // plugin. Both dispose calls are documented idempotent, so running this
  // after deactivate() is safe.
  private unloadRegistrations(pluginId: string): void {
    const reg = this.registered[pluginId];
    if (reg) {
      try {
        reg.bridge.dispose();
      } catch (e) {
        log.warn(
          `[${pluginId}] registered bridge dispose threw: ${(e as Error).message}`
        );
      }
      delete this.registered[pluginId];
    }
    try {
      this.pluginChannel?.disposePlugin(pluginId);
    } catch (e) {
      log.warn(
        `[${pluginId}] channel disposePlugin threw: ${(e as Error).message}`
      );
    }
    try {
      this.mainStoreClient?.disposeDataForPlugin(pluginId);
    } catch (e) {
      log.warn(
        `[${pluginId}] disposeDataForPlugin threw: ${(e as Error).message}`
      );
    }
  }

  // The only directory uninstall may delete is the one the plugin id itself
  // names: realpath(<plugins root>)/@scope/name. The row's path came from
  // discovery, but deletion is irreversible, so a corrupted row pointing at
  // the root, a parent, a sibling or another plugin is refused rather than
  // contained. A null target means the folder is already gone. `scopeDir` is
  // the id-derived <root>/@scope, the only parent uninstall may tidy up.
  // `root` and `expected` are returned too, so the post-retire re-check can
  // reconcile against the same resolved root rather than comparing two
  // independently resolved strings by exact equality.
  private async resolveDeletableDir(
    pluginId: string,
    rowPath: string
  ): Promise<{
    target: string | null;
    scopeDir: string;
    root: string;
    expected: string;
  }> {
    const refuse = () =>
      new Error(`Refusing to delete "${rowPath}": not the plugin's own folder`);
    if (!PLUGIN_NAME_PATTERN.test(pluginId)) throw refuse();
    const [scope, name] = pluginId.split("/");

    const root = await realpathWithVfsFallback(userRoot());
    const scopeDir = path.join(root, scope);
    const expected = path.join(scopeDir, name);
    if (!isPathInside(root, expected)) throw refuse();

    let target: string;
    try {
      target = await realpathWithVfsFallback(rowPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { target: null, scopeDir, root, expected };
      }
      throw err;
    }
    if (
      !(await isReconciledPathEqual(
        userRoot(),
        root,
        expected,
        rowPath,
        target
      ))
    ) {
      throw refuse();
    }
    return { target, scopeDir, root, expected };
  }

  // Remove the id-derived @scope directory only when it is empty. rmdirSync
  // is non-recursive by construction, so a sibling plugin appearing in the
  // window makes it fail, and that failure is the correct outcome.
  private removeScopeDirIfEmpty(scopeDir: string): void {
    try {
      if (readdirSync(scopeDir).length === 0) rmdirSync(scopeDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY") {
        log.warn(
          `[plugins] could not remove empty scope dir ${scopeDir}: ${(err as Error).message}`
        );
      }
    }
  }

  // Test-only accessors. Production code should reference the runtime
  // fields directly.
  isStarted(): boolean {
    return this.started;
  }

  getActivationEpoch(pluginId: string): number | undefined {
    return this.activationEpoch[pluginId];
  }
}

// The installer stages a replacement as <root>/@scope/.<name>.staging-* and
// parks the old copy as .<name>.previous-*. Staging dirs are removed on every
// exit path, so one present at boot is garbage from a crash mid-swap and is
// deleted here; a previous copy survives only when its restore failed and is
// kept for the user. Discovery never loads either. Every path here comes
// from readdir of our own root, never from a caller.
async function pruneInstallLeftovers(): Promise<void> {
  const root = await realpathOrNull(userRoot());
  if (!root) return;
  for (const scope of safeReaddir(root)) {
    if (!scope.startsWith("@")) continue;
    // readdir follows a symlinked @scope, and a lexical check on the joined
    // path would still pass, so the scope itself is resolved and must be a
    // real child of the root before anything under it is enumerated.
    const scopeOriginal = path.join(root, scope);
    const scopeReal = await realpathOrNull(scopeOriginal);
    if (
      !scopeReal ||
      !(await isReconciledPathEqual(
        userRoot(),
        root,
        scopeOriginal,
        scopeOriginal,
        scopeReal
      ))
    ) {
      log.warn(
        `[plugins] skipping install-leftover scan of ${path.join(root, scope)}: not a real directory inside the plugins root`
      );
      continue;
    }
    for (const entry of safeReaddir(scopeReal)) {
      if (!entry.startsWith(".")) continue;
      const leftover = path.join(scopeReal, entry);
      if (
        !isPathInside(root, leftover) ||
        path.dirname(leftover) !== scopeReal
      ) {
        continue;
      }
      try {
        if (!lstatSync(leftover).isDirectory()) continue;
        // A parked previous copy is the user's recovery path after a replace
        // whose rollback failed; it is reported, never deleted automatically.
        if (/\.previous-[0-9a-f]+$/.test(entry)) {
          log.warn(
            `[plugins] previous copy of @${scope.slice(1)}/${entry.slice(1).replace(/\.previous-[0-9a-f]+$/, "")} kept at ${leftover}; remove it by hand once recovered`
          );
          continue;
        }
        rmSync(leftover, { recursive: true, force: true });
        log.info(`[plugins] removed install leftover ${leftover}`);
      } catch (err) {
        log.warn(
          `[plugins] could not remove install leftover ${leftover}: ${(err as Error).message}`
        );
      }
    }
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// stat, not lstat: a dev plugin folder may legitimately be a symlink.
function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

// Null when the path no longer exists (already removed); other errors
// propagate so a permissions problem is never mistaken for "gone".
async function realpathOrNull(target: string): Promise<string | null> {
  try {
    return await realpathWithVfsFallback(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
}

// Active-runtime singleton. Published by start(), cleared by shutdown().
// The pluginManager/index.ts facade reads through this pointer rather than
// holding its own reference.
let activeMainPluginRuntime: MainPluginRuntime | null = null;

export function getMainPluginRuntime(): MainPluginRuntime | null {
  return activeMainPluginRuntime;
}

function setMainPluginRuntime(runtime: MainPluginRuntime | null): void {
  activeMainPluginRuntime = runtime;
}
