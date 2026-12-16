// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomUUID } from "crypto";

import { lore } from "@lore-vcs/sdk";
import { ipcEvent } from "@shared/ipcEvents";
import { app, BrowserWindow, powerMonitor } from "electron";

import { createCommandTimeline } from "./commandTimeline";
import { createGrantConfirmer, defaultShowMessageBox } from "./confirmGrant";
import { createHandleRegistry } from "./handleRegistry";
import {
  createInflightSidecar,
  recordAbandonedCommands,
} from "./inflightSidecar";
import { createJournal, journalFileNameFor, pruneJournals } from "./journal";
import { createMetaChangeCounts } from "./metaChangeCounts";
import { createObservability } from "./observability";
import { createOperationRegistry } from "./operations";
import { createProcessGone } from "./processGone";
import { createProcessSampler } from "./processSample";
import {
  createSenderRateLimiter,
  initObservabilityRecordIPC,
  shutdownObservabilityRecordIPC,
} from "./recordIPC";
import { createRendererLongTasks } from "./rendererLongTasks";
import { createRepositoryContextStore } from "./repositoryContext";
import { createSharedStoreLookup } from "./sharedStore";
import { createStallDetector, parseStallThresholdMs } from "./stallDetector";
import { createStartupRecorder } from "./startupRecord";
import { createStateSaveSummary } from "./stateSaveSummary";
import { createStuckCommands } from "./stuckCommands";
import { windowKindOf } from "./windowKinds";
import { createWindowResponsiveness } from "./windowResponsiveness";
import {
  loadConsentState,
  parseConsentChoice,
  saveConsentChoice,
} from "../database/consentStore";
import { setStateSaveObserver } from "../database/database";
import { readActiveViewRules } from "../fs/readActiveViewRules";
import { setWorkerLifecycleObserver } from "../lore/loreWorkerManager";

import type { HandleRegistry } from "./handleRegistry";
import type {
  FreezeContext,
  ViewScope,
  WindowKind,
  WorkerLifecycleRecord,
} from "./types";
import type { WorkerLifecycleEvent } from "../lore/loreWorkerManager";
import type {
  ObservabilityConsentChoice,
  ObservabilityConsentSetResult,
} from "@shared/observability";

type CommandTimeline = ReturnType<typeof createCommandTimeline>;

// The part of the registry lore.ts needs to attach its commands; key is the
// renderer's operation key, recordIdFor the id main minted for it.
export interface OperationCommandSink {
  owns(senderId: number | string, key: string): boolean;
  addCommand(senderId: number | string, key: string, commandId: string): void;
  recordIdFor(senderId: number | string, key: string): string | undefined;
}

export interface CommandObservability {
  timeline: CommandTimeline;
  handles: HandleRegistry;
  operations?: OperationCommandSink;
}

type Log = { warn(...a: unknown[]): void };

const HANDLED_CHANNELS = [
  ipcEvent.OBSERVABILITY_CAPABILITIES,
  ipcEvent.OBSERVABILITY_CONSENT_GET,
  ipcEvent.OBSERVABILITY_CONSENT_SET,
  ipcEvent.OBSERVABILITY_OPERATION_OPEN,
] as const;

// Real use opens a handful per user action; this leaves headroom for bursts
// such as a reload while bounding what a hostile sender can make main do.
const OPEN_BURST = 32;
const OPEN_REFILL_PER_SECOND = 8;

// Only these fields reach the registry, which validates each; the sender cannot
// name a repository root, main supplies its own.
function openRequestOf(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const { key, kind, trigger, cause, metaKinds } = raw as Record<
    string,
    unknown
  >;
  return { key, kind, trigger, cause, metaKinds };
}

function workerLifecycleRecord(
  event: Exclude<WorkerLifecycleEvent, { type: "exitRequested" }>,
  timestamp: string
): WorkerLifecycleRecord {
  const base = {
    kind: "workerLifecycle",
    schemaVersion: 1,
    timestamp,
    role: event.role,
  } as const;
  if (event.type === "spawn") {
    const { pid, cause, spawnCount } = event;
    return { ...base, event: "spawn", pid, cause, spawnCount };
  }
  const { pid, exitCode, reason, lifetimeMs, commandsLost } = event;
  return {
    ...base,
    event: "exit",
    ...(pid === undefined ? {} : { pid }),
    exitCode,
    reason,
    lifetimeMs,
    commandsLost,
  };
}

function windowKindOfSender(sender: unknown): WindowKind {
  try {
    const window = BrowserWindow.fromWebContents(
      sender as Electron.WebContents
    );
    return window ? windowKindOf(window) : "other";
  } catch {
    return "other";
  }
}

async function viewScopeOf(root: string): Promise<ViewScope> {
  try {
    const view = await readActiveViewRules(root);
    if (view.status === "absent") return "full";
    if (view.status === "read") return view.rules.length ? "partial" : "full";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export function createObservabilityRuntime(opts: {
  logsDir: string;
  log: Log;
  confirmGrant?: () => Promise<boolean>;
  now?: () => number;
  getAppMetrics?: () => Electron.ProcessMetric[];
}) {
  const { log } = opts;
  const confirmGrant =
    opts.confirmGrant ??
    createGrantConfirmer({ showMessageBox: defaultShowMessageBox }).confirm;
  const journalFileName = journalFileNameFor(process.pid);
  try {
    pruneJournals(opts.logsDir, journalFileName);
  } catch (err) {
    log.warn("[observability] journal pruning failed", err);
  }
  const journal = createJournal({
    dir: opts.logsDir,
    fileName: journalFileName,
  });
  const handles = createHandleRegistry();
  const ctx = createRepositoryContextStore();
  const shared = createSharedStoreLookup({
    sdk: lore,
    log,
    correlationId: () => randomUUID(),
  });

  // Off until initIPC reads the stored choice: the database opens after the
  // runtime is built, and nothing may leave the machine before consent is known.
  let consentGranted = false;
  const observability = createObservability({
    journal,
    isConsentGranted: () => consentGranted,
    log,
  });

  const now = opts.now ?? (() => performance.timeOrigin + performance.now());
  const nowIso = () => new Date().toISOString();
  const context = (root?: string) => ({
    ...ctx.get(root),
    sharedStore: shared.useOf(root),
  });
  const schedule = (fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    // A pending record must not keep main alive at quit.
    timer.unref?.();
    return () => clearTimeout(timer);
  };

  const timeline = createCommandTimeline({
    emit: (record) => observability.record(record),
    now,
    nowIso,
    context,
    sharedStorePathOf: shared.storePathOf,
    handles,
    schedule,
  });

  const operations = createOperationRegistry({
    emit: (record) => observability.record(record),
    now,
    nowIso,
    context,
    schedule,
  });
  const startup = createStartupRecorder({
    emit: (record) => observability.record(record),
    now,
    nowIso,
  });
  const stateSaves = createStateSaveSummary({
    emit: (record) => observability.record(record),
    nowIso,
  });
  const metaChanges = createMetaChangeCounts({
    emit: (record) => observability.record(record),
    nowIso,
  });

  const longTasks = createRendererLongTasks({
    emit: (record) => observability.record(record),
    nowIso,
    kindOfSender: windowKindOfSender,
  });

  const processSampler = createProcessSampler({
    emit: (record) => observability.record(record),
    getAppMetrics: opts.getAppMetrics ?? (() => app.getAppMetrics()),
    nowIso,
    log,
  });

  const freezeContext = (): FreezeContext => ({
    commandsInFlight: timeline.inFlightSnapshot(),
    openOperations: operations.openSnapshot(),
  });
  const stallDetector = createStallDetector({
    emit: (record) => observability.record(record),
    now,
    nowIso,
    context: freezeContext,
    thresholdMs: parseStallThresholdMs(
      process.env.LORE_DESKTOP_STALL_THRESHOLD_MS
    ),
  });
  const sidecar = createInflightSidecar({
    dir: opts.logsDir,
    pid: process.pid,
    log,
  });
  const stuckCommands = createStuckCommands({
    emit: (record) => observability.record(record),
    now,
    nowIso,
    inFlight: () => timeline.watchInFlight(),
    sidecar,
  });
  const onSuspendForWatchdog = () => stuckCommands.suspend();
  const onResumeForWatchdog = () => stuckCommands.resume();
  const windows = createWindowResponsiveness({
    emit: (record) => observability.record(record),
    now,
    nowIso,
    context: freezeContext,
    kindOf: windowKindOf,
  });
  const processGone = createProcessGone({
    emit: (record) => observability.record(record),
    nowIso,
    schedule,
    kindOf: windowKindOf,
  });
  const onWindowCreated = (_event: unknown, window: Electron.BrowserWindow) => {
    windows.watch(window);
    processGone.watch(window);
  };
  const onChildProcessGone = (_event: unknown, details: Electron.Details) =>
    processGone.childGone(details);

  setStateSaveObserver((timing) => stateSaves.addWrite(timing));
  setWorkerLifecycleObserver((event) => {
    if (event.type === "exitRequested") {
      processGone.noteRequestedWorkerExit(event.role, event.workerKey);
      return;
    }
    if (event.type === "exit" && event.reason !== "crash") {
      processGone.noteRequestedWorkerExited(event.role, event.workerKey);
    }
    observability.record(workerLifecycleRecord(event, nowIso()));
  });
  processSampler.start();
  stallDetector.start();
  recordAbandonedCommands({
    dir: opts.logsDir,
    pid: process.pid,
    emit: (record) => observability.record(record),
    nowIso,
    log,
  });
  stuckCommands.start();
  try {
    app.on("browser-window-created", onWindowCreated);
    app.on("child-process-gone", onChildProcessGone);
  } catch (err) {
    log.warn("[observability] could not watch windows", err);
  }
  try {
    powerMonitor.on("suspend", onSuspendForWatchdog);
    powerMonitor.on("resume", onResumeForWatchdog);
  } catch (err) {
    log.warn("[observability] could not watch sleep and wake", err);
  }

  // Tracked here rather than read from ctx, which keeps no getter for it.
  let loadedRoot: string | undefined;
  let ipc: Electron.IpcMain | undefined;
  // Rebuilt by initIPC, so shutdownIPC drops every sender's bucket with it.
  let openLimiter: ReturnType<typeof createSenderRateLimiter> | undefined;

  // Senders whose destroyed event already drops their operations; outlives
  // initIPC, since the registry does.
  const watchedSenders: Record<string, true> = Object.create(null);

  function watchSender(sender: unknown, key: string): void {
    if (watchedSenders[key]) return;
    const target = sender as { once?: unknown; on?: unknown };
    const subscribe =
      typeof target.once === "function" ? target.once : target.on;
    if (typeof subscribe !== "function") return;
    try {
      subscribe.call(sender, "destroyed", () => {
        delete watchedSenders[key];
        operations.dropSender(key);
      });
      watchedSenders[key] = true;
    } catch (err) {
      // Unwatched, its operations still end by timeout or at quit.
      log.warn("[observability] could not watch an operation sender", err);
    }
  }

  // Synchronous on purpose: the renderer tags payloads with its key without
  // waiting for this reply, and IPC from one frame arrives in order, so the key
  // must be registered before the handler yields.
  function openOperation(
    event: Electron.IpcMainInvokeEvent,
    raw: unknown
  ): boolean {
    try {
      const sender = (event as { sender?: { id?: unknown } } | undefined)
        ?.sender;
      const senderId = sender?.id;
      // Without a sender id nothing could later prove it owns the operation.
      if (typeof senderId !== "number" || !openLimiter) return false;
      // Each open costs an id, a timer and a journal record, so a flooding
      // sender is refused before any of them.
      const bucket = openLimiter.stateFor(sender, String(senderId));
      if (!openLimiter.takeToken(bucket)) return false;
      watchSender(sender, String(senderId));
      const request = openRequestOf(raw);
      if (!request) return false;
      return operations.open(senderId, {
        ...request,
        repositoryRoot: loadedRoot,
      });
    } catch (err) {
      log.warn("[observability] operation open failed", err);
      return false;
    }
  }

  // Ownership is checked per payload, so one renderer or plugin cannot write
  // into another's operation.
  function ifOwned(senderId: string, key: string, fn: () => void) {
    if (operations.owns(senderId, key)) fn();
  }

  function applyConsent(granted: boolean): void {
    consentGranted = granted;
    // Synchronous, so turning sharing off stops the next record.
    observability.setConsent(granted);
  }

  function trySave(choice: ObservabilityConsentChoice): boolean {
    try {
      saveConsentChoice(choice);
      return true;
    } catch (err) {
      log.warn("[observability] could not save the consent choice", err);
      return false;
    }
  }

  // An unreadable store cannot confirm the save, so it reports saved: false.
  function consentResult(saved: boolean): ObservabilityConsentSetResult {
    try {
      return { state: loadConsentState(), saved };
    } catch (err) {
      log.warn("[observability] could not read the consent choice", err);
      return { state: { needsPrompt: true }, saved: false };
    }
  }

  // Bumped by every deny, so a grant whose dialog was open when the user
  // turned sharing off cannot turn it back on.
  let denyGeneration = 0;

  function deny(): ObservabilityConsentSetResult {
    denyGeneration++;
    applyConsent(false);
    return consentResult(trySave("denied"));
  }

  async function grant(): Promise<ObservabilityConsentSetResult> {
    // Dismissing a repeat confirmation would otherwise turn sharing off.
    if (consentGranted) return consentResult(true);
    const generation = denyGeneration;
    let confirmed = false;
    try {
      confirmed = await confirmGrant();
    } catch (err) {
      log.warn("[observability] grant confirmation failed", err);
    }
    // Torn down while the dialog was open: the database may already be closed.
    if (!ipc) return { state: { needsPrompt: true }, saved: false };
    if (generation !== denyGeneration) {
      return { ...consentResult(false), declined: true };
    }
    if (!confirmed) {
      applyConsent(false);
      const saved = trySave("denied");
      return { ...consentResult(saved), declined: true };
    }
    // Sharing is only turned on once the choice is stored.
    if (!trySave("granted")) return consentResult(false);
    applyConsent(true);
    return consentResult(true);
  }

  function shutdownIPC(): void {
    if (!ipc) return;
    try {
      shutdownObservabilityRecordIPC();
      for (const channel of HANDLED_CHANNELS) ipc.removeHandler(channel);
    } catch (err) {
      log.warn("[observability] IPC teardown failed", err);
    }
    ipc = undefined;
    openLimiter = undefined;
  }

  return {
    timeline,
    handles,
    operations,

    markProcessStart: (at: number) => startup.markProcessStart(at),
    markAppReady: () => startup.markAppReady(),
    markWindowShown: () => startup.markWindowShown(),
    watchRendererView: (webContents: Electron.WebContents, kind: WindowKind) =>
      processGone.watchView(webContents, kind),

    onRepositoryLoaded(root: string): void {
      try {
        loadedRoot = root;
        ctx.setLoadedRoot(root);
        void viewScopeOf(root)
          .then((scope) => ctx.setViewScope(root, scope))
          .catch(() => {});
        // Not awaited: a load must never wait on sharedStoreList.
        void shared.refresh(root, randomUUID());
      } catch (err) {
        log.warn("[observability] repository load bookkeeping failed", err);
      }
    },

    onRepositoryUnloaded(root: string): void {
      try {
        handles.clearRepository(root);
        loadedRoot = undefined;
        ctx.setLoadedRoot(undefined);
      } catch (err) {
        log.warn("[observability] repository unload bookkeeping failed", err);
      }
    },

    initIPC(ipcMain: Electron.IpcMain): void {
      try {
        const state = loadConsentState();
        consentGranted = state.choice === "granted" && !state.needsPrompt;
      } catch (err) {
        log.warn("[observability] could not read the consent choice", err);
      }
      observability.setConsent(consentGranted);

      initObservabilityRecordIPC(ipcMain, {
        onCommandHandled: (commandId, handledAt) =>
          timeline.handled(commandId, handledAt),
        onRepositoryContext: (fields) => ctx.update(fields),
        onOperationStep: (sender, key, step) =>
          ifOwned(sender, key, () => operations.addStep(sender, key, step)),
        onOperationJoined: (sender, key, commandId) =>
          ifOwned(sender, key, () => {
            // Unknown or another sender's commands are dropped, so a renderer
            // cannot put free text or a foreign command into the record.
            const recordId = timeline.recordIdFor(sender, commandId);
            if (recordId !== undefined) {
              operations.addJoined(sender, key, recordId);
            }
          }),
        onOperationCached: (sender, key) =>
          ifOwned(sender, key, () => operations.addCached(sender, key)),
        onOperationFirstVisible: (sender, key, at, fallback) =>
          ifOwned(sender, key, () =>
            operations.markFirstVisible(sender, key, at, fallback)
          ),
        onOperationSettled: (sender, key, outcome, at) =>
          ifOwned(sender, key, () =>
            operations.settle(sender, key, outcome, at)
          ),
        // Only the source needs owning: the registry resolves by for this
        // sender alone, and closes the source even when by does not resolve.
        onOperationSuperseded: (sender, key, by) =>
          ifOwned(sender, key, () => operations.supersede(sender, key, by)),
        onFirstUsable: (sender, at, screen) =>
          startup.markFirstUsable(sender, at, screen),
        onStateSaveSend: (sendMs) => stateSaves.addSend(sendMs),
        onMetaChange: (outcome) => metaChanges.add(outcome),
        onLongTasks: (sender, minute) => longTasks.add(sender, minute),
      });
      openLimiter = createSenderRateLimiter({
        now,
        capacity: OPEN_BURST,
        refillPerSecond: OPEN_REFILL_PER_SECOND,
      });
      ipcMain.handle(ipcEvent.OBSERVABILITY_OPERATION_OPEN, openOperation);
      ipcMain.handle(ipcEvent.OBSERVABILITY_CAPABILITIES, () => ({
        remote: observability.capabilities.remote,
      }));
      ipcMain.handle(ipcEvent.OBSERVABILITY_CONSENT_GET, () =>
        loadConsentState()
      );
      ipcMain.handle(
        ipcEvent.OBSERVABILITY_CONSENT_SET,
        (
          _event,
          raw: unknown
        ):
          | ObservabilityConsentSetResult
          | Promise<ObservabilityConsentSetResult> => {
          const choice = parseConsentChoice(raw);
          if (!choice) {
            log.warn("[observability] ignored an invalid consent choice");
            return consentResult(false);
          }
          // Without a remote provider there is nothing to consent to.
          if (!observability.capabilities.remote) return consentResult(false);
          // Denied never waits on a dialog; only a grant needs the user's confirmation.
          return choice === "granted" ? grant() : deny();
        }
      );
      ipc = ipcMain;
    },

    shutdownIPC,

    async shutdown(deadlineMs: number): Promise<void> {
      setStateSaveObserver(undefined);
      setWorkerLifecycleObserver(undefined);
      processSampler.stop();
      stallDetector.stop();
      stuckCommands.stop();
      try {
        app.removeListener("browser-window-created", onWindowCreated);
        app.removeListener("child-process-gone", onChildProcessGone);
      } catch (err) {
        log.warn("[observability] could not unwatch windows", err);
      }
      processGone.stop();
      try {
        powerMonitor.removeListener("suspend", onSuspendForWatchdog);
        powerMonitor.removeListener("resume", onResumeForWatchdog);
      } catch (err) {
        log.warn("[observability] could not unwatch sleep and wake", err);
      }
      // Emitted before the provider shuts down and the journal closes, so the
      // session's last records reach both.
      for (const [what, flush] of [
        // Workers are stopped by now, so a cancelled command has usually ended
        // and only those still running are recorded.
        ["unfinished commands", () => stuckCommands.recordUnfinished()],
        ["command timeline", () => timeline.flush()],
        ["operations", () => operations.flushAll()],
        ["startup", () => startup.flush()],
        ["state-save summary", () => stateSaves.flush("quit")],
        [".lore-change counts", () => metaChanges.flush()],
        [
          "window responsiveness",
          () => {
            windows.flush();
            windows.stop();
          },
        ],
      ] as const) {
        try {
          flush();
        } catch (err) {
          log.warn(`[observability] ${what} flush failed`, err);
        }
      }
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // The provider is told the deadline, but quit must not trust it to keep it.
        await Promise.race([
          observability.shutdown(deadlineMs),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, deadlineMs);
          }),
        ]);
        clearTimeout(timer);
      } catch (err) {
        log.warn("[observability] shutdown failed", err);
      }
      try {
        journal.close();
      } catch (err) {
        log.warn("[observability] journal close failed", err);
      }
      // Only once the unfinishedCommand records are on disk, so a kill during
      // shutdown still leaves the commands for the next launch.
      sidecar.remove();
      shutdownIPC();
    },
  };
}
