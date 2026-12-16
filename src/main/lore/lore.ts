// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomUUID } from "crypto";
import { existsSync } from "fs";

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
import { evictVerifiedRoot } from "../utils/repositoryRoot";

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

// Delete/move run in-process with no cancel route, and an unresponsive Lore
// service has been seen to hang them forever. Bounded on inactivity, not total
// time, so a slow call on a large repository is not mistaken for a hang. On a
// timeout the call keeps running in the background.
export const INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS = 60_000;

function hasInstanceCommandTimeout(call: LoreCommandName): boolean {
  return (
    call === "repositoryInstanceDelete" || call === "repositoryInstanceMove"
  );
}

// Keyed by main's pinned repository path. Cleared only when the stream truly
// ends, not on timeout: a timed-out call still mutates the repository, and a
// second attempt would run against the same source concurrently.
const busyInstanceCommandRepos: Record<string, true> = Object.create(null);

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
  observability?: CommandObservability,
  // Asked on every delete: it is permanent, so no capability skips it.
  // Omitted means delete is always refused.
  confirmInstanceDelete?: (repositoryPath: string) => Promise<boolean>,
  // Asked only for a target no capability covers. Omitted means such a
  // target is always refused.
  confirmInstanceMove?: (
    repositoryPath: string,
    targetPath: string
  ) => Promise<boolean>,
  // Runs after a successful move so main stops pointing at the vanished
  // source. sourceStillLoaded is false when another repository was opened
  // before a timed-out move finished; that one must be left alone.
  onInstanceMoved?: (
    sourcePath: string,
    targetPath: string,
    sourceStillLoaded: boolean
  ) => void | Promise<void>,
  // Runs after a successful delete, with the same sourceStillLoaded rule.
  onInstanceDeleted?: (
    repositoryPath: string,
    sourceStillLoaded: boolean
  ) => void | Promise<void>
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
    const isMove = args.loreLibCall === "repositoryInstanceMove";
    const isDelete = args.loreLibCall === "repositoryInstanceDelete";
    const moveTargetPath = isMove
      ? ((args.loreLibArgs as { targetPath?: unknown } | undefined)
          ?.targetPath as string)
      : "";
    const cloneOwner = isClone ? cloneOwnerOf(args, senderId) : "";
    // Decided before dispatch: lorelib writes wherever it is pointed, so a
    // target must sit in a folder main handed out or the user picked in its
    // dialog, or the user must approve it in main's own dialog. Preview
    // scratch clones are main's own paths; move has no such exception, since
    // every destination is a location the user is actively relocating into.
    let heldParentCapability = false;
    let targetRefusal: string | undefined;
    // Only this call's own reservation may be released: a refused-as-busy
    // call must not clear the in-flight call's marker.
    let claimedBusy = false;
    if ((isMove || isDelete) && busyInstanceCommandRepos[args.repositoryPath]) {
      // "In progress" rather than "running": the earlier call may still be
      // sitting at its own confirmation dialog, not dispatched to Lore yet.
      targetRefusal = `Not ${isMove ? "moved" : "deleted"}: a previous instance delete or move on ${args.repositoryPath} is still in progress`;
    } else if (isClone || args.loreLibCall === "repositoryCreate") {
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
    } else if (isMove) {
      // Reserved before the confirmation await, or two concurrent calls both
      // pass the busy check and both show a dialog.
      busyInstanceCommandRepos[args.repositoryPath] = true;
      claimedBusy = true;
      heldParentCapability = claimParentCapability(moveTargetPath);
      if (!heldParentCapability) {
        const declined =
          (await confirmInstanceMove?.(
            args.repositoryPath,
            moveTargetPath
          ).catch((error: unknown) => {
            log.error("Move target confirmation failed:", error);
            return false;
          })) !== true;
        // claimConfirmedTarget passes an existing empty folder (for
        // clone/create); the absence recheck below covers move.
        heldParentCapability =
          !declined && claimConfirmedTarget(moveTargetPath);
        if (!heldParentCapability) {
          targetRefusal = declined
            ? `Not moved: ${moveTargetPath} was not confirmed`
            : `Not moved: ${moveTargetPath} is not in a folder chosen for it`;
          delete busyInstanceCommandRepos[args.repositoryPath];
        }
      }
      // Re-checked regardless of path: claimParentCapability also accepts
      // an existing plain directory, so neither path re-asserts absence.
      if (heldParentCapability && existsSync(moveTargetPath)) {
        targetRefusal = `Not moved: ${moveTargetPath} now exists`;
        delete busyInstanceCommandRepos[args.repositoryPath];
      }
    } else if (isDelete) {
      // See the isMove branch above: reserved before the confirmation await.
      busyInstanceCommandRepos[args.repositoryPath] = true;
      claimedBusy = true;
      const confirmed =
        (await confirmInstanceDelete?.(args.repositoryPath).catch(
          (error: unknown) => {
            log.error("Delete confirmation failed:", error);
            return false;
          }
        )) === true;
      if (!confirmed) {
        targetRefusal = `Not deleted: ${args.repositoryPath} was not confirmed`;
        delete busyInstanceCommandRepos[args.repositoryPath];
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
    // Set once the stream's own .finally() owns releasing the reservation.
    let busyMarkerHandedToStream = false;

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

        // Move and delete, already reserved above.
        const useInactivityTimeout = hasInstanceCommandTimeout(loreLibCall);
        let inactivityTimer: NodeJS.Timeout | undefined;
        let timedOutFlag = false;
        let onInactivityTimeout: (() => void) | undefined;
        const timedOut = new Promise<void>((resolveTimeout) => {
          onInactivityTimeout = () => {
            timedOutFlag = true;
            resolveTimeout();
          };
        });
        const armInactivityTimer = () => {
          if (!useInactivityTimeout) return;
          clearTimeout(inactivityTimer);
          inactivityTimer = setTimeout(
            () => onInactivityTimeout?.(),
            INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS
          );
        };
        armInactivityTimer();

        // Set even after a timeout, when `status` is no longer updated: the
        // stream's .finally() still needs the real outcome.
        let backgroundCompleteStatus: number | undefined;
        // Set by runLifecycleTransition's catch below on a throw.
        let lifecycleUpdateFailed = false;
        // Runs inline on COMPLETE, or from .finally() after a timeout; never both.
        let lifecycleHandled = false;
        async function runLifecycleTransition(): Promise<void> {
          if (lifecycleHandled) return;
          lifecycleHandled = true;
          evictVerifiedRoot(args.repositoryPath);
          // Read now, not at dispatch: UNLOAD_REPOSITORY/LOAD_REPOSITORY are
          // not serialized with busyInstanceCommandRepos, so after a timeout
          // the user can open another repository before this completes.
          const sourceStillLoaded =
            getLoadedRepositoryRoot() === args.repositoryPath;
          try {
            if (isMove) {
              await onInstanceMoved?.(
                args.repositoryPath,
                moveTargetPath,
                sourceStillLoaded
              );
            } else if (isDelete) {
              await onInstanceDeleted?.(args.repositoryPath, sourceStillLoaded);
            }
          } catch (error) {
            // The files already moved or went; only main's follow-up failed.
            // Report it, since main may still point at the old source.
            log.error(
              `${loreLibCall} succeeded but Desktop failed to complete its lifecycle update for ${args.repositoryPath}:`,
              error
            );
            lifecycleUpdateFailed = true;
          }
        }

        const consume = async () => {
          for await (const loreEvent of iterable) {
            if (loreEvent.tag === LoreEventTag.COMPLETE) {
              backgroundCompleteStatus = loreEvent.data.status;
            }
            // After a timeout this commandId's lifecycle has already ended, so
            // a late event must not be delivered or change the result.
            if (timedOutFlag) continue;
            armInactivityTimer();

            if (
              (isMove || isDelete) &&
              loreEvent.tag === LoreEventTag.COMPLETE &&
              loreEvent.data.status === 0
            ) {
              // Held back until the transition settles: the delete thunk
              // resolves on this event (resolveOnComplete), not the reply.
              clearTimeout(inactivityTimer);
              await runLifecycleTransition();
              status = lifecycleUpdateFailed ? 1 : loreEvent.data.status;
              errorLogMessage = lifecycleUpdateFailed
                ? `${loreLibCall} finished, but Desktop failed to complete its own lifecycle update — ${isDelete ? "remove the deleted repository from Desktop's list" : "open the repository at its new location"}`
                : errorLogMessage;
              deliver(
                lifecycleUpdateFailed
                  ? { ...loreEvent, data: { ...loreEvent.data, status: 1 } }
                  : loreEvent
              );
              continue;
            }

            deliver(loreEvent);
            // Capture terminal status & error from the relevant events.
            if (loreEvent.tag === LoreEventTag.COMPLETE) {
              status = loreEvent.data.status;
              // COMPLETE alone can carry the error (e.g. no remote configured).
              errorLogMessage ??= loreEvent.data.error?.message || undefined;
            } else if (
              loreEvent.tag === LoreEventTag.LOG &&
              loreEvent.data.level === LoreLogLevel.ERROR
            ) {
              errorLogMessage = stripLocationSuffix(
                stripVariantSuffix(loreEvent.data.message)
              );
            }
          }
        };

        if (useInactivityTimeout) {
          // Caught here, not below: this may settle after the timeout has
          // answered the caller, and only then may the reservation clear.
          busyMarkerHandedToStream = true;
          const running = consume()
            .catch((error) => {
              log.error(formatLoreThrow(errorContext(), error));
            })
            .finally(async () => {
              // Covers a timed-out call that later succeeds in the background.
              if (backgroundCompleteStatus === 0) {
                await runLifecycleTransition();
              }
              // Released only after the transition, or a second call could
              // dispatch against the source mid-transition.
              delete busyInstanceCommandRepos[args.repositoryPath];
            });
          await Promise.race([running, timedOut]);
          clearTimeout(inactivityTimer);
          if (timedOutFlag) {
            status = 1;
            // Not "may be unresponsive": the SDK sends one event per phase,
            // so a single long phase (e.g. deleting many files) can go quiet
            // for over a minute while genuinely still working.
            errorLogMessage = `No response from Lore for ${INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS / 1000}s; it may still be finishing in the background`;
            log.warn(
              `${loreLibCall} had no activity for ${INSTANCE_COMMAND_INACTIVITY_TIMEOUT_MS / 1000}s; abandoned in the background, it may still be running (${args.commandId})`
            );
          }
        } else {
          await consume();
        }
      }
    } catch (error) {
      // Stream ended abnormally; log for diagnosis.
      log.error(formatLoreThrow(errorContext(), error));
    } finally {
      // A throw before the stream took over (writeViewFile, the dispatch
      // itself) would otherwise leave the repository busy until restart.
      if (claimedBusy && !busyMarkerHandedToStream) {
        delete busyInstanceCommandRepos[args.repositoryPath];
      }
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

// A hanging-stream test never settles, so its busy mark would leak into the next.
export function __resetBusyInstanceCommandReposForTests(): void {
  for (const key of Object.keys(busyInstanceCommandRepos)) {
    delete busyInstanceCommandRepos[key];
  }
}
