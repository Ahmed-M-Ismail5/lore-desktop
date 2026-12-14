// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { subscribeGlobalBatch } from "@renderer/utils/loreEventDispatcher";
import {
  isProgressRowCommand,
  releaseProgressRowCommand,
} from "@renderer/utils/loreProgressRowCommands";
import { subscribeQueueActivity } from "@renderer/utils/loreQueue";
import {
  IN_FLIGHT_REVEAL_MS,
  parseInFlightSummary,
} from "@shared/inFlightCommands";
import {
  classifyLockWait,
  isRepositoryLockWaitLog,
  lockWaitedSeconds,
} from "@shared/loreLogRelevance";

import {
  addLongRunningOperation,
  removeLongRunningOperation,
  removeInFlightCommand,
  setInFlightCommands,
  setMainBackgroundCount,
  setQueuedBackgroundCount,
  setQueuedActivity,
  removeQueuedActivity,
  setLoadedCounts,
  setLongRunningOperationLockWait,
} from "../slices/longRunningOperationsSlice";

import type { ILockWait } from "../slices/longRunningOperationsSlice";
import type { AppDispatch, RootState } from "../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";
import type { InFlightCommand } from "@shared/inFlightCommands";

export const LONG_RUNNING_THRESHOLD_MS = IN_FLIGHT_REVEAL_MS;
const COUNT_FLUSH_MS = 500;

const countedTagByCommand: Record<string, LoreEventTag> = {
  branchList: LoreEventTag.BRANCH_LIST_ENTRY,
  revisionHistory: LoreEventTag.REVISION_HISTORY_ENTRY,
};

interface ITrackedCommand {
  loreCall: string;
  repositoryPath: string;
  startedAt: number;
  lockWait?: ILockWait;
  published: boolean;
  // Read once at LORE_INVOKE and kept: a cancelled read's call runs on until
  // LORE_INVOKE_END and must not surface as a new row.
  hasProgressRow: boolean;
}

// Same inference as repositoryLockAlertMiddleware: Lore emits no "lock
// acquired" event, and main forwards only relevant LOGs, so any non-LOG event
// means the command is past the lock.
const isPastLockEvent = (event: LoreEvent) =>
  event?.tag !== undefined && event.tag !== LoreEventTag.LOG;

const logMessage = (event: LoreEvent | undefined) =>
  event?.tag === LoreEventTag.LOG ? event.data?.message : undefined;

// Every Lore call is tracked in memory, but only reaches the store once it is
// worth a toast row: a call stuck on the shared-store lock. Publishing every call would cost two dispatches per invoke.
export const longRunningOperationsMiddleware: Middleware =
  (storeApi: MiddlewareAPI<AppDispatch, RootState>) => (next) => {
    // Keyed by commandId (runtime-controlled ulid).
    const tracked: Record<string, ITrackedCommand> = Object.create(null);

    const counts: Record<string, number> = Object.create(null);
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    let publishedCounts: Record<string, number> = Object.create(null);

    const visibleCounts = () => {
      const visible: Record<string, number> = Object.create(null);
      const inFlight = storeApi.getState().longRunningOperations?.inFlight;
      for (const row of inFlight ?? []) {
        if (row.trigger !== "user" || !Object.hasOwn(counts, row.commandId)) {
          continue;
        }
        if (tracked[row.commandId]?.hasProgressRow) continue;
        visible[row.commandId] = counts[row.commandId];
      }
      return visible;
    };

    const sameCounts = (
      a: Record<string, number>,
      b: Record<string, number>
    ) => {
      const keys = Object.keys(a);
      return (
        keys.length === Object.keys(b).length &&
        keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
      );
    };

    const flushCounts = () => {
      flushTimer = undefined;
      const visible = visibleCounts();
      if (sameCounts(visible, publishedCounts)) return;
      publishedCounts = visible;
      storeApi.dispatch(setLoadedCounts({ ...visible }));
    };

    const scheduleFlush = () => {
      flushTimer ??= setTimeout(flushCounts, COUNT_FLUSH_MS);
    };

    const publish = (commandId: string, command: ITrackedCommand) => {
      command.published = true;
      storeApi.dispatch(
        addLongRunningOperation({
          commandId,
          operation: {
            loreCall: command.loreCall,
            repositoryPath: command.repositoryPath,
            startedAt: command.startedAt,
            ...(command.lockWait ? { lockWait: { ...command.lockWait } } : {}),
            ...(command.hasProgressRow ? { hasProgressRow: true } : {}),
          },
        })
      );
    };

    const unpublish = (commandId: string, command: ITrackedCommand) => {
      command.published = false;
      storeApi.dispatch(removeLongRunningOperation(commandId));
    };

    const startLockWait = (
      commandId: string,
      command: ITrackedCommand,
      message: string | undefined
    ) => {
      command.lockWait = {
        kind: classifyLockWait(message, command.repositoryPath),
        since: Date.now() - lockWaitedSeconds(message) * 1000,
      };
      if (command.published) {
        storeApi.dispatch(
          setLongRunningOperationLockWait({
            commandId,
            lockWait: { ...command.lockWait },
          })
        );
      } else {
        publish(commandId, command);
      }
    };

    const endLockWait = (commandId: string, command: ITrackedCommand) => {
      command.lockWait = undefined;
      if (!command.published) return;
      unpublish(commandId, command);
    };

    let queueRows: InFlightCommand[] = [];
    let revealedQueueIds = "[]";
    let queueRevealTimer: ReturnType<typeof setTimeout> | undefined;
    const endedQueueIds: Record<string, true> = Object.create(null);
    let queuedBackgroundCount = 0;

    const publishQueueRows = () => {
      queueRevealTimer = undefined;
      const now = Date.now();
      const revealed = queueRows.filter(
        (row) => now - row.startedAt >= LONG_RUNNING_THRESHOLD_MS
      );
      const pending = queueRows.filter(
        (row) => now - row.startedAt < LONG_RUNNING_THRESHOLD_MS
      );
      if (pending.length > 0) {
        const oldest = Math.min(...pending.map((row) => row.startedAt));
        queueRevealTimer = setTimeout(
          publishQueueRows,
          Math.max(1, LONG_RUNNING_THRESHOLD_MS - (now - oldest))
        );
      }
      const signature = JSON.stringify(
        revealed.map((row) => [row.commandId, row.phase])
      );
      if (signature === revealedQueueIds) return;
      revealedQueueIds = signature;
      storeApi.dispatch(setQueuedActivity(revealed));
    };

    subscribeQueueActivity((rows) => {
      const incoming: Record<string, true> = Object.create(null);
      for (const row of rows) incoming[row.commandId] = true;
      for (const id of Object.keys(endedQueueIds)) {
        if (!incoming[id]) delete endedQueueIds[id];
      }
      queueRows = rows.filter((row) => !endedQueueIds[row.commandId]);
      const backgroundCount = queueRows.filter(
        (row) => row.trigger === "background"
      ).length;
      if (backgroundCount !== queuedBackgroundCount) {
        queuedBackgroundCount = backgroundCount;
        storeApi.dispatch(setQueuedBackgroundCount(backgroundCount));
      }
      clearTimeout(queueRevealTimer);
      publishQueueRows();
    });

    window.api.onLoreInFlight((_ipcEvent, summary) => {
      const { commands, backgroundCount } = parseInFlightSummary(summary);
      storeApi.dispatch(setMainBackgroundCount(backgroundCount));
      storeApi.dispatch(setInFlightCommands(commands));
      if (Object.keys(counts).length > 0) scheduleFlush();
    });

    window.api.onLoreInvoke((_ipcEvent, args) => {
      const commandId = args?.commandId;
      const loreLibCall = args?.loreLibCall;
      if (typeof commandId !== "string" || typeof loreLibCall !== "string") {
        return;
      }
      const command: ITrackedCommand = {
        loreCall: loreLibCall,
        repositoryPath:
          typeof args?.repositoryPath === "string" ? args.repositoryPath : "",
        startedAt: Date.now(),
        published: false,
        hasProgressRow: isProgressRowCommand(commandId),
      };
      tracked[commandId] = command;
    });

    // Main sends this from a finally, so it covers success, failure and cancel.
    window.api.onLoreInvokeEnd((_ipcEvent, args) => {
      const commandId = args?.commandId;
      if (typeof commandId !== "string") return;
      releaseProgressRowCommand(commandId);
      // Main's summary can lag an end by up to a second; drop the row now so
      // its Cancel never targets a finished command.
      if (
        storeApi
          .getState()
          .longRunningOperations?.inFlight?.some(
            (inFlight) => inFlight.commandId === commandId
          )
      ) {
        storeApi.dispatch(removeInFlightCommand(commandId));
      }
      if (
        storeApi
          .getState()
          .longRunningOperations?.queued?.some(
            (queued) => queued.commandId === commandId
          )
      ) {
        storeApi.dispatch(removeQueuedActivity(commandId));
      }
      if (queueRows.some((row) => row.commandId === commandId)) {
        endedQueueIds[commandId] = true;
        queueRows = queueRows.filter((row) => row.commandId !== commandId);
      }
      if (Object.hasOwn(counts, commandId)) {
        delete counts[commandId];
        if (Object.hasOwn(publishedCounts, commandId)) scheduleFlush();
      }
      const command = tracked[commandId];
      if (!command) return;
      delete tracked[commandId];
      if (command.published) {
        storeApi.dispatch(removeLongRunningOperation(commandId));
      }
    });

    subscribeGlobalBatch((events, { commandId }) => {
      const command = tracked[commandId];
      if (!command) return;

      const countedTag = Object.hasOwn(countedTagByCommand, command.loreCall)
        ? countedTagByCommand[command.loreCall]
        : undefined;
      const loaded =
        countedTag === undefined
          ? 0
          : events.filter((event) => event?.tag === countedTag).length;
      if (loaded > 0) {
        counts[commandId] = (counts[commandId] ?? 0) + loaded;
        scheduleFlush();
      }

      const lastWarnIndex = events.findLastIndex(isRepositoryLockWaitLog);
      const lastPastIndex = events.findLastIndex(isPastLockEvent);
      if (lastWarnIndex > lastPastIndex) {
        if (!command.lockWait) {
          startLockWait(commandId, command, logMessage(events[lastWarnIndex]));
        }
      } else if (lastPastIndex !== -1 && command.lockWait) {
        endLockWait(commandId, command);
      }
    });

    return (action) => next(action);
  };
