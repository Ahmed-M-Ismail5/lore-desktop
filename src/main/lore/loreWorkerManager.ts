// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
//
// Runs cancellable Lore calls (scan/clone/list/info) in utilityProcess workers.
// Cheap, frequent calls (list/info) share one long-lived worker to avoid paying
// the koffi FFI + logConfigure startup cost per command; their cancel is
// graceful (the worker breaks the targeted stream). Clone and scan each run in
// their own single-use worker so cancel can KILL it — their native work can't
// be interrupted in-process, so only killing the process truly stops it
// (ref 20300). revisionHistory needs that same hard stop but runs far too often
// for a worker per call, so every revisionHistory command shares ONE long-lived
// worker, which runs invokes concurrently.
//
// Two kills protect that shared worker, because the SDK offers no abort for the
// walk behind revisionHistory and a graceful cancel only stops event delivery,
// leaving the walk free to run on: it dies once every command on it has been
// cancelled (provider dispose and repository close cancel them all at once —
// navigation does not), and a partially-cancelled worker dies as soon as it
// goes idle. Either way the next invoke forks a fresh one. Measured 2026-10-13,
// no residual CPU or SDK I/O was observable after a cancel, so both kills are
// belt-and-braces, not a fix for a measured leak.
// TODO: Drop both kills once the SDK can abort a revisionHistory walk (ref 24385)
//
// A credential change recycles that worker too, not just the shared one: its
// reads go remote and lorelib caches the token map per process.
//
// See usesDedicatedWorker / usesRevisionHistoryWorker in @shared/loreWorker.

import { randomUUID } from "crypto";
import { join } from "node:path";

import {
  usesDedicatedWorker,
  usesRevisionHistoryWorker,
} from "@shared/loreWorker";
import { app, utilityProcess } from "electron";
import log from "electron-log";

import { childProcessEnv } from "../utils/childProcessEnv";
import { treeKill } from "../utils/treeKill";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { InvokeArguments, LoreInvokeResult } from "@shared/invoke";
import type {
  LoreCancelReason,
  LoreWorkerRole,
  WorkerExitReason,
  WorkerInbound,
  WorkerOutbound,
} from "@shared/loreWorker";

// Grace window before a shutdown kill, mirroring scripts/dev.mjs.
const SHUTDOWN_GRACE_MS = 4000;
// How long a worker asked to exit gets before it is killed; LoreCore may still
// be flushing stores in a background task.
export const WORKER_EXIT_GRACE_MS = 12_000;
// After a force kill, how long shutdown waits for the exit: observability
// shuts down once this resolves, and an exit after that is never recorded.
const FORCED_EXIT_WAIT_MS = 500;

// Each worker holds the native lib, its heap and a thread pool; an idle
// long-lived one is released and respawned lazily on the next call.
export const IDLE_EVICT_MS = 60_000;

export type WorkerLifecycleEvent =
  | {
      type: "spawn";
      role: LoreWorkerRole;
      pid: number;
      // The Lore command that forked the worker, or "warmup".
      cause: string;
      spawnCount: number;
    }
  | {
      type: "exit";
      role: LoreWorkerRole;
      // Pairs this exit with its exitRequested; unique per worker, not a pid.
      workerKey: number;
      pid: number | undefined;
      exitCode: number;
      reason: WorkerExitReason;
      lifetimeMs: number;
      commandsLost: number;
    }
  | {
      type: "exitRequested";
      role: LoreWorkerRole;
      workerKey: number;
      reason: WorkerExitReason;
    };

let lifecycleObserver: ((event: WorkerLifecycleEvent) => void) | undefined;

export function setWorkerLifecycleObserver(
  fn?: (event: WorkerLifecycleEvent) => void
): void {
  lifecycleObserver = fn;
}

function notifyLifecycle(event: WorkerLifecycleEvent): void {
  try {
    lifecycleObserver?.(event);
  } catch (err) {
    // Observing must never break worker bookkeeping.
    log.warn("lore-worker lifecycle observer threw", err);
  }
}

const spawnCounts: Record<LoreWorkerRole, number> = {
  "lore-worker-shared": 0,
  "lore-worker-dedicated": 0,
  "lore-worker-history": 0,
};
type WorkerInfo = {
  role: LoreWorkerRole;
  key: number;
  forkedAt: number;
  pid?: number;
};
let nextWorkerKey = 0;
// child.pid is unset once the process has exited, so it is kept from spawn.
const workerInfo = new Map<Electron.UtilityProcess, WorkerInfo>();
// Why the manager killed a worker; the first reason wins, so a re-kill at
// shutdown does not hide an earlier cancel. An exit without one is a crash.
const exitReasons = new Map<Electron.UtilityProcess, WorkerExitReason>();

function markExitReason(
  child: Electron.UtilityProcess,
  reason: WorkerExitReason
): void {
  if (exitReasons.has(child)) return;
  exitReasons.set(child, reason);
  const info = workerInfo.get(child);
  if (info) {
    notifyLifecycle({
      type: "exitRequested",
      role: info.role,
      workerKey: info.key,
      reason,
    });
  }
}

function killWorker(
  child: Electron.UtilityProcess,
  reason: WorkerExitReason
): void {
  markExitReason(child, reason);
  treeKill(child);
}

type Pending = {
  resolve: (result: LoreInvokeResult) => void;
  onEvent: (event: LoreEvent) => void;
};

let sharedWorker: Electron.UtilityProcess | undefined;
const pending: Record<string, Pending> = Object.create(null);
// commandId -> the worker running it, so cancel/exit can target the right one.
const ownerWorker: Record<string, Electron.UtilityProcess> =
  Object.create(null);
// Single-use workers (clone) whose cancel KILLS the process rather than
// gracefully breaking a stream.
const dedicatedWorkers = new Set<Electron.UtilityProcess>();
// The current long-lived revisionHistory worker — the one new invokes land on.
// Not dedicated (it outlives a single command) and not the shared worker (it
// can be killed).
let revisionHistoryWorker: Electron.UtilityProcess | undefined;
// Every live revisionHistory worker, current or retired — membership, not the
// handle, is what tells cancel() to kill rather than only break the stream,
// since a retired one no longer matches the handle.
const revisionHistoryWorkers = new Set<Electron.UtilityProcess>();
// Commands cancel() was asked to stop. Kill-based cancels resolve through the
// worker's exit handler, which cannot otherwise tell a requested kill from a
// crash — this set is what marks their results cancelled rather than failed.
const cancelRequested = new Set<string>();
// Dedicated workers cancelled before they spawned: kill() has no process to
// signal yet, so the kill is issued from the spawn event instead.
const killOnSpawn = new Set<Electron.UtilityProcess>();
// Retired workers that still had commands in flight, killed once the last one
// resolves, with the reason they were retired for.
const retiring = new Map<Electron.UtilityProcess, WorkerExitReason>();
// revisionHistory workers that took a graceful cancel but were kept alive for a
// sibling command. The cancelled command posts its own result, which clears
// pending, ownerWorker and cancelRequested for it — this marker is the only
// surviving record that the process was ever cancelled.
const tainted = new Set<Electron.UtilityProcess>();
// Status reads on the shared worker. A graceful cancel leaves the native read
// holding the repository lock, which stalls the write queued behind it (a
// branch switch), so these cancels kill the worker when nothing else is wanted.
const statusCommands = new Set<string>();
const supersededCancels = new Set<string>();
// Workers a kill has been issued for, until their exit handler fires. treeKill
// is best-effort (taskkill is async and a failed exit is unobserved), so
// shutdown must still be able to await and re-kill them.
const terminating = new Set<Electron.UtilityProcess>();

// Detaching a worker drops the only handle shutdown could have found it by, so
// it has to be parked in terminating before the kill is issued.
function killDetached(
  child: Electron.UtilityProcess,
  reason: WorkerExitReason
): void {
  terminating.add(child);
  killWorker(child, reason);
}

// ownerWorker is the single source of truth for load; a parallel counter would
// have to be unwound on result, exit, cancel-kill and shutdown alike.
function ownedCommands(child: Electron.UtilityProcess): string[] {
  return Object.keys(ownerWorker).filter((id) => ownerWorker[id] === child);
}

// Nothing still on this worker is wanted, so killing it can't take down work
// anybody is waiting for. A cancelled command keeps its pending entry until its
// own late result arrives, which is why plain idleness is too strict a test.
function allCancelled(child: Electron.UtilityProcess): boolean {
  return ownedCommands(child).every((id) => cancelRequested.has(id));
}

// Retired by a recycle or a cancelled status read: outlive only wanted reads.
function reapIfRetired(child: Electron.UtilityProcess): void {
  const reason = retiring.get(child);
  if (reason === undefined || !allCancelled(child)) return;
  retiring.delete(child);
  if (reason === "cancel-kill") killDetached(child, reason);
  else stopDetached(child, reason);
}

// The sibling that spared a cancelled revisionHistory worker has now finished,
// so nothing is left to protect the reads the cancel could not stop. Only a
// worker that took such a cancel qualifies — allCancelled is
// vacuously true of an untouched idle one, and killing that would destroy reuse.
function reapIfTaintedAndCancelled(child: Electron.UtilityProcess): void {
  if (!tainted.has(child) || !allCancelled(child)) return;
  if (revisionHistoryWorker !== child) return;
  revisionHistoryWorker = undefined;
  tainted.delete(child);
  killDetached(child, "cancel-kill");
}

const exitGraceTimers = new Map<Electron.UtilityProcess, NodeJS.Timeout>();

function clearExitGraceTimer(child: Electron.UtilityProcess): void {
  const timer = exitGraceTimers.get(child);
  if (timer === undefined) return;
  clearTimeout(timer);
  exitGraceTimers.delete(child);
}

// A hard kill right after COMPLETE can interrupt LoreCore's background store
// flush and corrupt index buckets, so ask the worker to exit and only kill if
// it does not.
function requestExit(
  child: Electron.UtilityProcess,
  reason: WorkerExitReason
): void {
  markExitReason(child, reason);
  terminating.add(child);
  child.postMessage({ type: "shutdown" } as WorkerInbound);
}

function exitGracefully(
  child: Electron.UtilityProcess,
  reason: WorkerExitReason
): void {
  requestExit(child, reason);
  const timer = setTimeout(() => {
    exitGraceTimers.delete(child);
    log.warn("lore-worker did not exit after shutdown; killing", {
      role: workerInfo.get(child)?.role,
      pid: workerInfo.get(child)?.pid,
    });
    killWorker(child, reason);
  }, WORKER_EXIT_GRACE_MS);
  timer.unref?.();
  exitGraceTimers.set(child, timer);
}

function hasRunningCall(child: Electron.UtilityProcess): boolean {
  return ownedCommands(child).length > 0 || tainted.has(child);
}

function stopDetached(
  child: Electron.UtilityProcess,
  reason: WorkerExitReason
): void {
  if (hasRunningCall(child)) killDetached(child, reason);
  else exitGracefully(child, reason);
}

const idleTimers = new Map<Electron.UtilityProcess, NodeJS.Timeout>();

function clearIdleTimer(child: Electron.UtilityProcess): void {
  const t = idleTimers.get(child);
  if (t === undefined) return;
  clearTimeout(t);
  idleTimers.delete(child);
}

function scheduleIdleEviction(child: Electron.UtilityProcess): void {
  clearIdleTimer(child);
  if (sharedWorker !== child && revisionHistoryWorker !== child) return;
  const timer = setTimeout(() => {
    idleTimers.delete(child);
    if (ownedCommands(child).length > 0) return;
    if (sharedWorker === child) sharedWorker = undefined;
    if (revisionHistoryWorker === child) revisionHistoryWorker = undefined;
    stopDetached(child, "idle");
  }, IDLE_EVICT_MS);
  timer.unref?.();
  idleTimers.set(child, timer);
}

function workerPath(): string {
  return join(__dirname, "loreWorker.js");
}

function createWorker(
  role: LoreWorkerRole,
  cause: string
): Electron.UtilityProcess {
  const child = utilityProcess.fork(workerPath(), [app.getPath("logs")], {
    serviceName: role,
    env: childProcessEnv(process.env),
  });
  const dedicated = role === "lore-worker-dedicated";
  if (dedicated) dedicatedWorkers.add(child);
  const info: WorkerInfo = {
    role,
    key: ++nextWorkerKey,
    forkedAt: Date.now(),
  };
  workerInfo.set(child, info);

  child.on("spawn", () => {
    info.pid = child.pid;
    spawnCounts[role]++;
    if (killOnSpawn.delete(child)) killWorker(child, "cancel-kill");
    if (info.pid === undefined) return;
    notifyLifecycle({
      type: "spawn",
      role,
      pid: info.pid,
      cause,
      spawnCount: spawnCounts[role],
    });
  });

  child.on("message", (msg: WorkerOutbound) => {
    if (msg.type === "shutdown") {
      log.info("lore-worker shutdown returned", {
        role,
        pid: info.pid,
        status: msg.status,
      });
      if (msg.status !== 0) {
        clearExitGraceTimer(child);
        killWorker(child, exitReasons.get(child) ?? "shutdown");
      }
      return;
    }
    const p = pending[msg.commandId];
    if (!p) return;
    if (msg.type === "events") {
      for (const event of msg.events) p.onEvent(event);
    } else if (msg.type === "result") {
      delete pending[msg.commandId];
      delete ownerWorker[msg.commandId];
      statusCommands.delete(msg.commandId);
      supersededCancels.delete(msg.commandId);
      // Either side may have observed the cancel first: the worker flags a
      // broken stream, the manager flags the request itself. The delete must
      // run unconditionally (not short-circuited behind msg.cancelled) or the
      // entry leaks whenever both sides flagged the same cancel.
      const managerCancelled = cancelRequested.delete(msg.commandId);
      const cancelled = Boolean(msg.cancelled) || managerCancelled;
      // A clone that finished despite its cancel-kill must not open the
      // repository; the kill may also have failed, so resolve here rather than
      // wait for an exit that may never come.
      if (dedicated && exitReasons.get(child) === "cancel-kill") {
        p.resolve({
          status: 1,
          errorMessage: "aborted (worker terminated)",
          cancelled: true,
        });
      } else {
        p.resolve({
          status: msg.status,
          errorMessage: msg.errorMessage,
          ...(cancelled ? { cancelled } : {}),
        });
      }
      // A dedicated worker handles exactly one command; retire it now so clone
      // workers don't accumulate.
      if (dedicated) {
        exitGracefully(child, "completed");
      } else {
        reapIfRetired(child);
        reapIfTaintedAndCancelled(child);
        if (ownedCommands(child).length === 0) scheduleIdleEviction(child);
      }
    }
  });

  // On any exit (unexpected crash, cancel-kill, or shutdown), fail every
  // command this worker still owns so callers don't hang, and drop handles so
  // the next call respawns lazily.
  child.on("exit", (exitCode: number) => {
    // Only the first exit counts; a repeated one has nothing left to report.
    if (workerInfo.get(child) === info) {
      workerInfo.delete(child);
      const commandsLost = ownedCommands(child).filter(
        (id) => pending[id] && !cancelRequested.has(id)
      ).length;
      log.info("lore-worker exited", {
        role,
        pid: info.pid,
        exitCode,
        reason: exitReasons.get(child) ?? "crash",
      });
      notifyLifecycle({
        type: "exit",
        role,
        workerKey: info.key,
        pid: info.pid,
        exitCode,
        reason: exitReasons.get(child) ?? "crash",
        lifetimeMs: Date.now() - info.forkedAt,
        commandsLost,
      });
    }
    exitReasons.delete(child);
    clearIdleTimer(child);
    clearExitGraceTimer(child);
    if (sharedWorker === child) sharedWorker = undefined;
    dedicatedWorkers.delete(child);
    // Dropping it here is what makes the next revisionHistory invoke fork a
    // replacement.
    if (revisionHistoryWorker === child) revisionHistoryWorker = undefined;
    revisionHistoryWorkers.delete(child);
    retiring.delete(child);
    tainted.delete(child);
    terminating.delete(child);
    killOnSpawn.delete(child);
    for (const [commandId, owner] of Object.entries(ownerWorker)) {
      if (owner !== child) continue;
      delete ownerWorker[commandId];
      statusCommands.delete(commandId);
      supersededCancels.delete(commandId);
      const p = pending[commandId];
      if (!p) continue;
      delete pending[commandId];
      // cancelled only when this exit was a requested cancel-kill; a genuine
      // crash must surface as a failure, not dissolve into a silent abort.
      const cancelled = cancelRequested.delete(commandId);
      p.resolve({
        status: 1,
        errorMessage: "aborted (worker terminated)",
        ...(cancelled ? { cancelled } : {}),
      });
    }
  });

  return child;
}

function ensureSharedWorker(cause: string): Electron.UtilityProcess {
  if (!sharedWorker) sharedWorker = createWorker("lore-worker-shared", cause);
  return sharedWorker;
}

function ensureRevisionHistoryWorker(cause: string): Electron.UtilityProcess {
  if (!revisionHistoryWorker) {
    revisionHistoryWorker = createWorker("lore-worker-history", cause);
    revisionHistoryWorkers.add(revisionHistoryWorker);
  }
  return revisionHistoryWorker;
}

// Fork the shared worker during app boot so the first status read of the
// initial repository load doesn't pay the fork + koffi + logConfigure cost on
// the critical path.
export function warmupLoreWorker(): void {
  scheduleIdleEviction(ensureSharedWorker("warmup"));
}

// Nothing on it is wanted any more (an idle worker owns nothing, so it is
// vacuously all-cancelled), so kill it now; otherwise let the in-flight reads
// finish on it and leave the kill to reapIfRetired.
function retireWorker(child: Electron.UtilityProcess | undefined): void {
  if (!child) return;
  if (allCancelled(child)) stopDetached(child, "recycle");
  else retiring.set(child, "recycle");
}

// Drop both long-lived workers once the credential store changed: lorelib
// caches the token map per process, so only a fresh fork reads the new store,
// and the revisionHistory worker's reads go remote too. See mutatesCredentials
// in @shared/loreWorker.
export function recycleWorkers(): void {
  const shared = sharedWorker;
  const history = revisionHistoryWorker;
  // Clearing the handles before any kill is what makes the next call fork a
  // replacement that reads the new credentials, rather than post to a process
  // that is going away.
  sharedWorker = undefined;
  revisionHistoryWorker = undefined;
  // Retirement supersedes the taint — this worker dies either way, and the
  // marker is only consulted for the current handle.
  if (history) tainted.delete(history);
  retireWorker(shared);
  retireWorker(history);
}

export function runInWorker(
  args: InvokeArguments,
  onEvent: (event: LoreEvent) => void,
  correlationId: string = randomUUID()
): Promise<LoreInvokeResult> {
  // Main's own callers mint their ids too; a second command under a live id
  // would take over the first one's pending result and stream.
  if (args.commandId in pending) {
    return Promise.resolve({
      status: 1,
      errorMessage: "A command with this id is already running",
    });
  }
  return new Promise((resolve) => {
    const child = usesDedicatedWorker(args)
      ? createWorker("lore-worker-dedicated", args.loreLibCall)
      : usesRevisionHistoryWorker(args)
        ? ensureRevisionHistoryWorker(args.loreLibCall)
        : ensureSharedWorker(args.loreLibCall);
    clearIdleTimer(child);
    pending[args.commandId] = { resolve, onEvent };
    ownerWorker[args.commandId] = child;
    if (args.loreLibCall === "repositoryStatus") {
      statusCommands.add(args.commandId);
    }
    child.postMessage({ type: "invoke", args, correlationId } as WorkerInbound);
  });
}

export function cancel(commandId: string, reason?: LoreCancelReason): void {
  const owner = ownerWorker[commandId];
  if (!owner) return;
  cancelRequested.add(commandId);
  if (reason === "superseded") supersededCancels.add(commandId);
  else supersededCancels.delete(commandId);
  // A kill is already in flight, and its exit handler resolves every command
  // this worker owns as cancelled. Detached revisionHistory workers stay
  // recognisable here, so without this a shutdown cancel-all would issue one
  // redundant kill per command still sitting on a dying process.
  if (terminating.has(owner)) return;
  if (dedicatedWorkers.has(owner)) {
    // Clone: kill the process so the native clone actually stops. The exit
    // handler resolves the pending as aborted.
    if (owner.pid === undefined) {
      markExitReason(owner, "cancel-kill");
      killOnSpawn.add(owner);
    } else {
      killWorker(owner, "cancel-kill");
    }
  } else if (revisionHistoryWorkers.has(owner)) {
    // Ask for the graceful stop first: if a sibling command is still wanted the
    // worker must survive, and breaking only this stream is all we can do.
    owner.postMessage({ type: "cancel", commandId } as WorkerInbound);
    // Once nothing on this worker is still wanted, kill it — the graceful
    // cancel stops event delivery but leaves the native walk running. The exit
    // handler resolves every owned pending as cancelled. Clearing the handle
    // first is what makes the next invoke fork a fresh worker.
    if (allCancelled(owner)) {
      if (revisionHistoryWorker === owner) revisionHistoryWorker = undefined;
      // Dropping it from retiring keeps the reap from issuing a second kill.
      retiring.delete(owner);
      tainted.delete(owner);
      killDetached(owner, "cancel-kill");
    } else if (owner === revisionHistoryWorker) {
      // A sibling command still needs it, so it stays in service; the marker is
      // what gets it killed once that sibling finishes. A retired worker needs
      // no marker — reapIfRetired already kills it once nothing is wanted.
      tainted.add(owner);
    }
  } else {
    // Shared worker: break just this command's stream, keeping the worker
    // alive for other in-flight commands.
    owner.postMessage({ type: "cancel", commandId } as WorkerInbound);
    // A retired one has nothing left to protect once its last command is
    // cancelled, and its late result may never arrive to trigger the reap.
    reapIfRetired(owner);
    const hasCancelledStatus =
      statusCommands.has(commandId) ||
      ownedCommands(owner).some(
        (id) =>
          statusCommands.has(id) &&
          cancelRequested.has(id) &&
          !supersededCancels.has(id)
      );
    // Clearing the handle first makes the next invoke fork a replacement.
    if (
      reason !== "superseded" &&
      hasCancelledStatus &&
      !terminating.has(owner)
    ) {
      if (allCancelled(owner)) {
        if (sharedWorker === owner) sharedWorker = undefined;
        retiring.delete(owner);
        killDetached(owner, "cancel-kill");
      } else if (owner === sharedWorker) {
        sharedWorker = undefined;
        retiring.set(owner, "cancel-kill");
      }
    }
  }
}

// Cancel everything (kill dedicated, graceful shared), give each worker a grace
// window to wind down, then force-kill whatever's left.
export async function shutdownLoreWorker(): Promise<void> {
  const workers = new Set<Electron.UtilityProcess>(dedicatedWorkers);
  for (const child of retiring.keys()) workers.add(child);
  for (const child of terminating) workers.add(child);
  if (revisionHistoryWorker) workers.add(revisionHistoryWorker);
  if (sharedWorker) workers.add(sharedWorker);
  if (workers.size === 0) return;
  // Marked before the cancels below, so their kills count as shutdown; a worker
  // already dying keeps the reason it was killed for.
  for (const child of workers) markExitReason(child, "shutdown");

  for (const commandId of Object.keys(ownerWorker)) cancel(commandId);
  // cancel() reaches only in-flight commands, so without this an idle shared or
  // revisionHistory worker waits out the whole grace window before being
  // killed, on every quit.
  const longLived = [sharedWorker, revisionHistoryWorker];
  sharedWorker = undefined;
  revisionHistoryWorker = undefined;
  for (const child of longLived) {
    if (!child || terminating.has(child)) continue;
    clearIdleTimer(child);
    if (hasRunningCall(child)) killDetached(child, "shutdown");
    else exitGracefully(child, "shutdown");
  }

  await Promise.all(
    [...workers].map(
      (child) =>
        new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            resolve();
          };
          child.once("exit", finish);
          // A worker finishing its post-result exit keeps its own, longer window.
          const graceMs = exitGraceTimers.has(child)
            ? Math.max(SHUTDOWN_GRACE_MS, WORKER_EXIT_GRACE_MS + 500)
            : SHUTDOWN_GRACE_MS;
          setTimeout(() => {
            if (done) return;
            log.warn("lore-worker did not exit on cancel; killing");
            killWorker(child, "shutdown");
            setTimeout(finish, FORCED_EXIT_WAIT_MS);
          }, graceMs);
        })
    )
  );
}
