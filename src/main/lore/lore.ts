// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomUUID } from "crypto";

import { lore } from "@lore-vcs/sdk";
import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { buildLoreGlobalArgs } from "@shared/invoke";
import { ipcEvent } from "@shared/ipcEvents";
import { stripLocationSuffix, stripVariantSuffix } from "@shared/loreErrors";
import {
  isCallerRelevantEvent,
  isRepositoryLockWaitLog,
} from "@shared/loreLogRelevance";
import {
  isCancellable,
  mutatesCredentials,
  usesDedicatedWorker,
  usesRevisionHistoryWorker,
  parseLoreCancelReason,
} from "@shared/loreWorker";
import { app, type IpcMainInvokeEvent, type WebContents } from "electron";
import log from "electron-log";

import { mayAdvanceEpoch } from "./epochAdvancingCalls";
import { createInFlightCommands, defaultTrigger } from "./inFlightCommands";
import {
  formatLoreError,
  formatLoreThrow,
  isErrorEvent,
  summarizeArgs,
  type LoreErrorContext,
} from "./loreErrorLog";
import { createLoreEventBatcher } from "./loreEventBatcher";
import { formatInvokeEnd } from "./loreInvokeLog";
import { enforceLoreInvokePolicy } from "./loreInvokePolicy";
import {
  cancel,
  recycleWorkers,
  runInWorker,
  warmupLoreWorker,
} from "./loreWorkerManager";
import { beginOwnLoreActivity } from "./ownLoreActivity";
import { redactLoreEvent } from "./redactLoreEvent";
import { resolveRepositoryPathArgs } from "./repositoryPathArgs";
import { cleanupViewFile, writeViewFile } from "./viewFile";
import {
  beginCloneAttempt,
  endCloneAttempt,
  scopedCloneOwner,
} from "../fs/cloneTargets";
import { isLoreRepository } from "../fs/isLoreRepository";
import {
  admitAfterLoreSuccess,
  claimConfirmedTarget,
  claimParentCapability,
} from "../fs/repositoryRegistry";
import { isScratchClonePath } from "../fs/scratchCloneDirectory";
import { getTmpFilesDir } from "../fs/tmpFilesDir";
import {
  describeLoreCall,
  isLoreCommandName,
  type LoreCommandName,
} from "../lore-allowlist";
import { getClonePerformanceOverrides } from "../performanceSettingsIPC";
import { broadCastEventToViews } from "../utils/broadcastEventToViews";

import type { Lane } from "../observability/types";
import type { CommandObservability } from "../observability/wiring";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type {
  InvokeArguments,
  IpcLoreEventBatch,
  LoreInvokeResult,
} from "@shared/invoke";

// Same clock as the renderer's enqueuedAt/requestedAt marks.
const epochNow = () => performance.timeOrigin + performance.now();

// Diagnostics must never break the command they observe.
function observe(fn: () => void) {
  try {
    fn();
  } catch {
    // Nothing to do: a recorder fault only costs the record.
  }
}

// operationId is renderer-supplied; same shape rule as the recorders' ids.
const OPAQUE_ID = /^[0-9A-Za-z_-]{1,64}$/;

function laneOf(args: InvokeArguments): Lane {
  if (!isCancellable(args)) return "in-process";
  if (usesDedicatedWorker(args)) return "dedicated-worker";
  if (usesRevisionHistoryWorker(args)) return "revision-history-worker";
  return "shared-worker";
}

function handleIdOf(value: unknown): number | undefined {
  const id = (value as { handleId?: unknown } | undefined)?.handleId;
  return typeof id === "number" && Number.isFinite(id) ? id : undefined;
}

// Prevent dead/torn-down renderer from aborting the caller.
function safeSend(
  target: WebContents,
  channel: ipcEvent,
  payload: IpcLoreEventBatch
) {
  if (target.isDestroyed()) return;
  try {
    target.send(channel, payload);
  } catch (err) {
    log.warn("Failed to send lore:event to a renderer", {
      commandId: payload.commandId,
      err,
    });
  }
}

// Retries share the same owner so cleanup authority is consistent.
function cloneOwnerOf(args: InvokeArguments, senderId: number): string {
  const owner = (args.metadata as { cloneOwner?: unknown } | undefined)
    ?.cloneOwner;
  return scopedCloneOwner(
    senderId,
    typeof owner === "string" && owner ? owner : args.commandId
  );
}

// commandId is chosen by the renderer, and plugins share its window.api. It
// keys worker routing, event delivery, the console buffer and cancellation, so
// an id already in flight is refused (it would take over that command's
// stream), and only the view that started a command may cancel it.
const MAX_COMMAND_ID_LENGTH = 256;
const commandCallers: Record<string, number> = Object.create(null);

function isUsableCommandId(commandId: unknown): commandId is string {
  return (
    typeof commandId === "string" &&
    commandId.length > 0 &&
    commandId.length <= MAX_COMMAND_ID_LENGTH &&
    !(commandId in commandCallers)
  );
}

export function initLoreIPC(
  ipcMain: Electron.IpcMain,
  getBroadcastingViews: () => WebContents[],
  // The repository main has loaded, "" when it has none. Required: it is the
  // only root a repository-pinned command may touch, so an omitted getter
  // would silently fall back to trusting the renderer's path.
  getLoadedRepositoryRoot: () => string,
  onCommandStart?: (args: InvokeArguments) => void,
  onCommandEnd?: (commandId: string) => void,
  onCommandEvents?: (commandId: string, events: LoreEvent[]) => void,
  // Asks the user, in main's own dialog, to approve a clone or create target
  // that no main-issued capability covers. Omitted means such targets are refused.
  confirmUnpickedTarget?: (target: string) => Promise<boolean>,
  observability?: CommandObservability
) {
  lore.logConfigure({
    file: true,
    fileMaxCount: 7,
    fileRolling: true,
    filePrefix: "lore-desktop",
    filePath: app.getPath("logs"),
    level: LoreLogLevel.INFO,
    // Use defaults from Lore
    categories: 0,
    fileMaxSize: 0,
  });

  const broadcast = broadCastEventToViews(getBroadcastingViews);
  const inFlight = createInFlightCommands({
    now: Date.now,
    schedule: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    push: (summary) => broadcast(ipcEvent.LORE_IN_FLIGHT, summary),
  });
  ipcMain.handle(
    ipcEvent.LORE_INVOKE,
    async (event, rawArgs: InvokeArguments): Promise<LoreInvokeResult> => {
      const receivedAt = epochNow();
      // Policy check before anything starts: refused calls run nothing.
      if (!isLoreCommandName(rawArgs.loreLibCall)) {
        log.warn(
          `Refused lore invoke: ${describeLoreCall(rawArgs.loreLibCall)} is not an allowed command`
        );
        throw new Error("Invalid lore method");
      }
      const loreLibCall = rawArgs.loreLibCall;
      if (!isUsableCommandId(rawArgs.commandId)) {
        log.warn(
          `Refused lore invoke: ${loreLibCall} reused or malformed its commandId`
        );
        throw new Error("Invalid lore command id");
      }
      // Claimed before the first await, so a concurrent duplicate is refused;
      // released however the command ends, a throw included.
      commandCallers[rawArgs.commandId] = event.sender.id;
      try {
        return await invokeClaimed(event, rawArgs, loreLibCall, receivedAt);
      } finally {
        delete commandCallers[rawArgs.commandId];
      }
    }
  );

  const invokeClaimed = async (
    event: IpcMainInvokeEvent,
    labelledArgs: InvokeArguments,
    loreLibCall: LoreCommandName,
    receivedAt: number
  ): Promise<LoreInvokeResult> => {
    // Dropped from the args before anything else sees them, so the broadcast,
    // the console, workers and the SDK never carry it.
    const {
      operationId: claimedOperationId,
      trigger: claimedTrigger,
      ...rawArgs
    } = labelledArgs;
    // One per command, minted here: a renderer-supplied one is stripped.
    const correlationId = randomUUID();
    const commandId = rawArgs.commandId;
    const timeline = observability?.timeline;
    const handles = observability?.handles;
    const operations = observability?.operations;
    // The renderer's operation key links the command; only the id main minted
    // for it is recorded.
    let operationKey: string | undefined;
    let operationId: string | undefined;
    observe(() => {
      if (
        typeof claimedOperationId === "string" &&
        OPAQUE_ID.test(claimedOperationId) &&
        operations?.owns(event.sender.id, claimedOperationId)
      ) {
        operationId = operations.recordIdFor(
          event.sender.id,
          claimedOperationId
        );
        if (operationId !== undefined) operationKey = claimedOperationId;
      }
    });
    const startTimeline = (lane: Lane, repositoryRoot: string | undefined) => {
      let recordId: string | undefined;
      observe(() => {
        recordId = timeline?.start(commandId, {
          command: loreLibCall,
          lane,
          correlationId,
          repositoryRoot,
          receivedAt,
          enqueuedAt: rawArgs.enqueuedAt,
          requestedAt: rawArgs.requestedAt,
          operationId,
          senderId: event.sender.id,
        });
      });
      // The minted id, never the renderer's commandId, goes into the record.
      if (operationKey !== undefined && recordId !== undefined) {
        const key = operationKey;
        const linked = recordId;
        observe(() => operations?.addCommand(event.sender.id, key, linked));
      }
    };

    // Confine repository and paths to main's roots before dispatch.
    let args: InvokeArguments;
    try {
      const loadedRoot = getLoadedRepositoryRoot();
      const policed = await enforceLoreInvokePolicy(
        rawArgs,
        loadedRoot,
        isLoreRepository
      );
      args = await resolveRepositoryPathArgs(policed, {
        repositoryRoot: loadedRoot,
        tempRoot: getTmpFilesDir(),
      });
    } catch (refusal) {
      const reason =
        refusal instanceof Error ? refusal.message : String(refusal);
      log.warn(`Refused lore invoke: ${JSON.stringify(reason)}`);
      // No root: the renderer's path was not accepted, so it keys nothing.
      observe(() => {
        startTimeline(laneOf(rawArgs), undefined);
        timeline?.end(commandId, {
          status: 1,
          cancelled: false,
          refused: true,
        });
      });
      throw refusal;
    }

    const lane = laneOf(args);
    // The policy's resolved root; "" (remote-only, clone before it exists) is none.
    const repositoryRoot = args.repositoryPath || undefined;
    startTimeline(lane, repositoryRoot);
    observe(() =>
      inFlight.begin(commandId, {
        command: loreLibCall,
        repositoryPath: args.repositoryPath,
        trigger: defaultTrigger(loreLibCall, claimedTrigger),
        cancellable: isCancellable(args),
        queuedAt: rawArgs.enqueuedAt,
      })
    );

    broadcast(ipcEvent.LORE_INVOKE, args);
    onCommandStart?.(args);

    log.info(
      `Invoke into Lore (${args.loreLibCall}) ${args.commandId} [${correlationId}]`
    );
    const invokeStartedAt = performance.now();

    // Serialize args only once, on first error.
    let cachedArgsSummary: string | undefined;
    const errorContext = (): LoreErrorContext => {
      cachedArgsSummary ??= summarizeArgs(args.loreLibArgs);
      return {
        commandId: args.commandId,
        correlationId,
        loreLibCall: args.loreLibCall,
        argsSummary: cachedArgsSummary,
      };
    };

    // Synthesize from terminal events; no buffering.
    let status = 1;
    let errorLogMessage: string | undefined;
    let cancelled = false;

    // Cache senderId before async operations.
    const senderId = event.sender.id;

    // Caller gets filtered events; console gets unfiltered batch.
    const batcher = createLoreEventBatcher((events) => {
      // Record for console replay when expanded.
      onCommandEvents?.(args.commandId, events);

      const callerEvents = events.filter(isCallerRelevantEvent);
      if (callerEvents.length > 0) {
        safeSend(event.sender, ipcEvent.LORE_EVENT, {
          commandId: args.commandId,
          events: callerEvents,
          ...(args.metadata ? { metadata: args.metadata } : {}),
        });
      }
      for (const view of getBroadcastingViews()) {
        if (view.id !== senderId) {
          safeSend(view, ipcEvent.LORE_EVENT, {
            commandId: args.commandId,
            events,
            ...(args.metadata ? { metadata: args.metadata } : {}),
          });
        }
      }
      // Each ship overwrites it, so the last one is the delivered mark.
      observe(() => timeline?.mark(commandId, "delivered"));
    });

    const addHandle = (loreEvent: LoreEvent, kind: "store" | "tree") =>
      observe(() => {
        const handleId = handleIdOf(loreEvent.data);
        if (handleId === undefined) return;
        handles?.add({
          handleId,
          kind,
          repositoryRoot: repositoryRoot ?? "",
          command: loreLibCall,
          lane,
          openedAt: epochNow(),
        });
      });

    // Single funnel for both in-process and worker paths.
    const deliver = (loreEvent: LoreEvent) => {
      observe(() => {
        if (isRepositoryLockWaitLog(loreEvent)) {
          inFlight.setPhase(commandId, "waitingForLock");
        } else if (loreEvent.tag === LoreEventTag.COMPLETE) {
          inFlight.setPhase(commandId, "showingResults");
        } else if (loreEvent.tag !== LoreEventTag.LOG) {
          inFlight.setPhase(commandId, "working");
        }
      });
      // Cheap per-event gate; only error-type events do any logging work.
      if (isErrorEvent(loreEvent)) {
        log.error(formatLoreError(errorContext(), loreEvent));
      }
      if (observability) {
        observe(() => timeline?.event(commandId, loreEvent));
        if (loreEvent.tag === LoreEventTag.STORAGE_OPENED) {
          addHandle(loreEvent, "store");
        } else if (loreEvent.tag === LoreEventTag.REVISION_TREE_LOADED) {
          addHandle(loreEvent, "tree");
        }
      }
      batcher.push(redactLoreEvent(loreEvent));
    };

    const isClone = args.loreLibCall === "repositoryClone";
    const cloneOwner = isClone ? cloneOwnerOf(args, senderId) : "";
    // Decided before dispatch: lorelib writes wherever it is pointed, so a
    // target must sit in a folder main handed out or the user picked in its
    // dialog, or the user must approve it in main's own dialog. Preview
    // scratch clones are main's own paths.
    let heldParentCapability = false;
    let targetRefusal: string | undefined;
    if (isClone || args.loreLibCall === "repositoryCreate") {
      heldParentCapability = claimParentCapability(args.repositoryPath);
      if (!heldParentCapability && !isScratchClonePath(args.repositoryPath)) {
        let confirmed = false;
        if (confirmUnpickedTarget) {
          observe(() => timeline?.mark(commandId, "dialogStart"));
          confirmed =
            (await confirmUnpickedTarget(args.repositoryPath).catch(
              (error: unknown) => {
                log.error("Clone/create target confirmation failed:", error);
                return false;
              }
            )) === true;
          observe(() => timeline?.mark(commandId, "dialogEnd"));
        }
        heldParentCapability =
          confirmed && claimConfirmedTarget(args.repositoryPath);
        if (!heldParentCapability) {
          targetRefusal = `Not cloned or created: ${args.repositoryPath} is not in a folder chosen for it`;
        }
      }
    }
    // Registration authorizes CLEANUP_PARTIAL_CLONE, so it comes only once the
    // target is authorized, and still before anything writes.
    const cloneRefusal =
      isClone && !targetRefusal
        ? beginCloneAttempt(args.repositoryPath, cloneOwner)
        : undefined;
    const registeredClone = isClone && !targetRefusal && !cloneRefusal;
    const refusal = targetRefusal ?? cloneRefusal;

    // Track so finally cleans up exactly what was written.
    let viewFilePath: string | undefined;

    // Paired with the finally below so a throw can't leave the repo marked busy.
    const endOwnLoreActivity = beginOwnLoreActivity(
      args.repositoryPath,
      mayAdvanceEpoch(loreLibCall, args.loreLibArgs)
    );
    try {
      // Strip renderer-controlled globals before dispatch.
      if (args.loreLibArgs && typeof args.loreLibArgs === "object") {
        const loreLibArgs = args.loreLibArgs as Record<string, unknown>;
        delete loreLibArgs.view;
        delete loreLibArgs.prefetch;
        delete loreLibArgs.sharedStorePath;
        if (isClone && !loreLibArgs.bare) {
          const cloneOverrides = await getClonePerformanceOverrides();
          if (cloneOverrides.sharedStorePath) {
            loreLibArgs.sharedStorePath = cloneOverrides.sharedStorePath;
          }
        }
        // Omitted means "leave alone"; empty array means "write empty file".
        if (args.viewRules !== undefined) {
          viewFilePath = await writeViewFile(args.viewRules);
          loreLibArgs.view = viewFilePath;
        }
      }

      if (refusal) {
        errorLogMessage = refusal;
      } else if (isCancellable(args)) {
        // Run cancellable calls in a worker so they can be killed on quit.
        observe(() => timeline?.mark(commandId, "dispatched"));
        observe(() => inFlight.setPhase(commandId, "working"));
        const result = await runInWorker(args, deliver, correlationId);
        status = result.status;
        errorLogMessage = result.errorMessage;
        cancelled = Boolean(result.cancelled);
      } else {
        observe(() => timeline?.mark(commandId, "dispatched"));
        observe(() => inFlight.setPhase(commandId, "working"));
        const iterable = lore[loreLibCall](
          buildLoreGlobalArgs(args, correlationId),
          {
            // @ts-expect-error TS interpolation loreLib methods that not always have args
            ...args.loreLibArgs,
          }
        ).asyncIter();

        for await (const loreEvent of iterable) {
          deliver(loreEvent);
          // Capture terminal status & error from the relevant events.
          if (loreEvent.tag === LoreEventTag.COMPLETE) {
            status = loreEvent.data.status;
          } else if (
            loreEvent.tag === LoreEventTag.LOG &&
            loreEvent.data.level === LoreLogLevel.ERROR
          ) {
            errorLogMessage = stripLocationSuffix(
              stripVariantSuffix(loreEvent.data.message)
            );
          }
        }
      }
    } catch (error) {
      // Stream ended abnormally; log for diagnosis.
      log.error(formatLoreThrow(errorContext(), error));
    } finally {
      // Flush before LORE_INVOKE_END so renderer can drop per-command buffers,
      // and before the end so the showingResults summary precedes the empty one.
      batcher.flush();
      observe(() => inFlight.end(commandId));
      endOwnLoreActivity(status === 0 && !cancelled);
      // Recycle on credential changes even if command failed.
      if (mutatesCredentials(args)) recycleWorkers();
      if (observability) {
        observe(() =>
          timeline?.end(commandId, {
            status,
            cancelled,
            ...(refusal ? { refused: true } : {}),
          })
        );
        if (
          status === 0 &&
          (loreLibCall === "storageClose" ||
            loreLibCall === "revisionTreeClose")
        ) {
          observe(() => {
            const handleId = handleIdOf(
              (args.loreLibArgs as { handle?: unknown } | undefined)?.handle
            );
            if (handleId !== undefined) handles?.remove(handleId);
          });
        }
      }
      broadcast(ipcEvent.LORE_INVOKE_END, args);
      onCommandEnd?.(args.commandId);
      log.info(
        formatInvokeEnd(args, {
          status,
          cancelled,
          durationMs: performance.now() - invokeStartedAt,
        })
      );
      await cleanupViewFile(viewFilePath);
    }

    if (registeredClone) {
      endCloneAttempt(
        args.repositoryPath,
        cloneOwner,
        status === 0 && !cancelled
      );
    }
    if (status === 0 && !cancelled) {
      admitAfterLoreSuccess(
        args.loreLibCall,
        args.repositoryPath,
        heldParentCapability
      );
    }

    let errorMessage = errorLogMessage;
    // The SDK can complete non-zero, or terminate abnormally, with no ERROR
    // event or ERROR-level LOG — otherwise leaving no trace anywhere.
    if (status !== 0 && !cancelled && !errorMessage) {
      errorMessage = `${args.loreLibCall} failed with no further detail (status ${status})`;
      log.error(
        `Lore command completed with status ${status} and no error detail: ${args.loreLibCall} (${args.commandId})`
      );
    }
    return { status, errorMessage, ...(cancelled ? { cancelled } : {}) };
  };

  // Only worker commands are cancellable; writes never run in a worker.
  ipcMain.on(
    ipcEvent.LORE_INVOKE_CANCEL,
    (event, commandId: unknown, reason: unknown) => {
      if (typeof commandId !== "string") return;
      if (commandCallers[commandId] !== event.sender.id) {
        log.warn("Refused lore cancel: not the caller of that command");
        return;
      }
      observe(() => observability?.timeline.cancelRequested(commandId));
      cancel(commandId, parseLoreCancelReason(reason));
    }
  );

  // Warm up shared worker to avoid startup cost on first command.
  warmupLoreWorker();
}

export function shutdownLoreIPC({
  callsStillRunning = false,
}: { callsStillRunning?: boolean } = {}) {
  if (callsStillRunning) {
    log.warn(
      "Skipping Lore shutdown: an in-process Lore call is still running"
    );
    return;
  }
  try {
    lore.shutdown();
  } catch (e) {
    log.error("Error during Lore shutdown:", e);
  }
}
