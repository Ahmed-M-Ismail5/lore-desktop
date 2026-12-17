// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { RepositoryLockMessage } from "@renderer/components/connected/BackgroundProcessesToastConnected/RepositoryLockMessage";
import { subscribeGlobalBatch } from "@renderer/utils/loreEventDispatcher";
import {
  classifyLockWait,
  isRepositoryLockWaitLog,
  lockWaitedSeconds,
} from "@shared/loreLogRelevance";
import { createElement } from "react";

import { addAlertBanner, removeAlertBanner } from "../slices/alertBannersSlice";

import type { AppDispatch, RootState } from "../store";
import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";
import type { InFlightCommand } from "@shared/inFlightCommands";

export const REPOSITORY_LOCKED_ALERT_ID = "repository-locked";

const NO_IN_FLIGHT: InFlightCommand[] = [];

// Lore emits no "lock acquired" event, only the wait WARN. Main filters the
// LOG stream (see loreLogRelevance), so any non-LOG event reaching the
// renderer means the command is past the lock and doing real work.
const isPastLockEvent = (event: LoreEvent) => event.tag !== LoreEventTag.LOG;

const logMessage = (event: LoreEvent | undefined) =>
  event?.tag === LoreEventTag.LOG ? event.data?.message : undefined;

// Lore waits on a held repository lock with no timeout, so without this the
// app just looks frozen while the CLI shows a warning. Shared-store waits are
// left to the waiting operation's toast row: the repository is not what is
// locked, so this banner would be wrong about it.
export const repositoryLockAlertMiddleware: Middleware =
  (storeApi: MiddlewareAPI<AppDispatch, RootState>) => (next) => {
    // Both keyed by commandId (runtime-controlled ulid).
    const repositoryPaths: Record<string, string> = Object.create(null);
    const waitingSince: Record<string, number> = Object.create(null);

    // MiddlewareAPI has no subscribe, so in-flight changes are relayed here.
    const listeners = new Set<() => void>();
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    };
    const currentInFlight = () =>
      storeApi.getState().longRunningOperations?.inFlight ?? NO_IN_FLIGHT;
    let lastInFlight = currentInFlight();

    const oldestWaitingCommandId = () => {
      let oldest: string | undefined;
      for (const id of Object.keys(waitingSince)) {
        if (oldest === undefined || waitingSince[id] < waitingSince[oldest]) {
          oldest = id;
        }
      }
      return oldest;
    };

    const stopWaiting = (commandId: string) => {
      delete waitingSince[commandId];
      // The banner follows the oldest waiter, which just changed.
      for (const listener of listeners) listener();
      if (Object.keys(waitingSince).length === 0) {
        storeApi.dispatch(removeAlertBanner(REPOSITORY_LOCKED_ALERT_ID));
      }
    };

    window.api.onLoreInvoke((args) => {
      if (
        typeof args?.commandId === "string" &&
        typeof args.repositoryPath === "string"
      ) {
        repositoryPaths[args.commandId] = args.repositoryPath;
      }
    });

    subscribeGlobalBatch((events, { commandId }) => {
      if (waitingSince[commandId] !== undefined) {
        if (events.some(isPastLockEvent)) {
          stopWaiting(commandId);
        }
        return;
      }

      const lastWarnIndex = events.findLastIndex(isRepositoryLockWaitLog);
      if (lastWarnIndex === -1) return;
      // The lock was already acquired within this flush; don't flash the banner.
      if (events.slice(lastWarnIndex + 1).some(isPastLockEvent)) return;

      const message = logMessage(events[lastWarnIndex]);
      const kind = classifyLockWait(message, repositoryPaths[commandId]);
      if (kind === "shared-store") return;

      const since = Date.now() - lockWaitedSeconds(message) * 1000;
      waitingSince[commandId] = since;
      // The message ticks on its own, so the banner is added once rather than
      // re-dispatched every second. A no-op while another wait already shows
      // it: the slice dedupes by id, keeping the earliest wait's time.
      storeApi.dispatch(
        addAlertBanner({
          id: REPOSITORY_LOCKED_ALERT_ID,
          status: "warning",
          message: createElement(RepositoryLockMessage, {
            since,
            getCommandId: oldestWaitingCommandId,
            subscribe,
            getInFlight: currentInFlight,
          }),
        })
      );
    });

    // Fallback for commands that finish without emitting a non-LOG event.
    window.api.onLoreInvokeEnd((args) => {
      const commandId = args?.commandId;
      if (typeof commandId !== "string") return;
      delete repositoryPaths[commandId];
      if (waitingSince[commandId] === undefined) return;
      stopWaiting(commandId);
    });

    return (action) => {
      const result = next(action);
      const inFlight = currentInFlight();
      if (inFlight !== lastInFlight) {
        lastInFlight = inFlight;
        for (const listener of listeners) listener();
      }
      return result;
    };
  };
