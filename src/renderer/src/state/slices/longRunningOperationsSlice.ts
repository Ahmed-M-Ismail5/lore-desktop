// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector, createSlice } from "@reduxjs/toolkit";
import { isProgressRowCommand } from "@renderer/utils/loreProgressRowCommands";

import type { RootState } from "../store";
import type { PayloadAction } from "@reduxjs/toolkit";
import type { InFlightCommand } from "@shared/inFlightCommands";
import type { LockWaitKind } from "@shared/loreLogRelevance";

export interface ILockWait {
  kind: LockWaitKind;
  since: number;
}

export interface ILongRunningOperation {
  loreCall: string;
  repositoryPath: string;
  startedAt: number;
  lockWait?: ILockWait;
  // A backgroundProcesses row already stands for this read, so the toast
  // shows that row (with its elapsed time) instead of a second one.
  hasProgressRow?: boolean;
}

export interface ILongRunningOperationsState {
  // Keyed by commandId (runtime-controlled ulid).
  operations: Record<string, ILongRunningOperation>;
  // Main's latest summary of commands past the reveal threshold.
  inFlight: InFlightCommand[];
  queued: InFlightCommand[];
  // Streamed branches/revisions so far, keyed by commandId; flushed in batches.
  loadedCounts: Record<string, number>;
  dismissedActivity: Record<string, true>;
  isBackgroundActivityDismissed: boolean;
  mainBackgroundCount: number;
  queuedBackgroundCount: number;
}

export const initialStateValue: ILongRunningOperationsState = {
  operations: Object.create(null),
  inFlight: [],
  queued: [],
  loadedCounts: Object.create(null),
  dismissedActivity: Object.create(null),
  isBackgroundActivityDismissed: false,
  mainBackgroundCount: 0,
  queuedBackgroundCount: 0,
};

function pruneDismissedActivity(state: ILongRunningOperationsState) {
  const known: Record<string, true> = Object.create(null);
  let hasBackground =
    state.mainBackgroundCount > 0 || state.queuedBackgroundCount > 0;
  for (const command of [...state.inFlight, ...state.queued]) {
    known[command.commandId] = true;
    if (command.trigger === "background") hasBackground = true;
  }
  for (const commandId of Object.keys(state.dismissedActivity)) {
    if (!known[commandId]) delete state.dismissedActivity[commandId];
  }
  if (!hasBackground) state.isBackgroundActivityDismissed = false;
}

const longRunningOperationsSlice = createSlice({
  name: "longRunningOperations",
  initialState: initialStateValue,
  reducers: {
    addLongRunningOperation: (
      state,
      action: PayloadAction<{
        commandId: string;
        operation: ILongRunningOperation;
      }>
    ) => {
      state.operations[action.payload.commandId] = action.payload.operation;
    },
    setLongRunningOperationLockWait: (
      state,
      action: PayloadAction<{ commandId: string; lockWait?: ILockWait }>
    ) => {
      const operation = state.operations[action.payload.commandId];
      if (!operation) return;
      if (action.payload.lockWait) {
        operation.lockWait = action.payload.lockWait;
      } else {
        delete operation.lockWait;
      }
    },
    setInFlightCommands: (state, action: PayloadAction<InFlightCommand[]>) => {
      state.inFlight = action.payload;
      pruneDismissedActivity(state);
    },
    setMainBackgroundCount: (state, action: PayloadAction<number>) => {
      state.mainBackgroundCount = action.payload;
      pruneDismissedActivity(state);
    },
    setQueuedBackgroundCount: (state, action: PayloadAction<number>) => {
      state.queuedBackgroundCount = action.payload;
      pruneDismissedActivity(state);
    },
    setQueuedActivity: (state, action: PayloadAction<InFlightCommand[]>) => {
      state.queued = action.payload;
      pruneDismissedActivity(state);
    },
    removeQueuedActivity: (state, action: PayloadAction<string>) => {
      state.queued = state.queued.filter(
        (command) => command.commandId !== action.payload
      );
      pruneDismissedActivity(state);
    },
    removeInFlightCommand: (state, action: PayloadAction<string>) => {
      state.inFlight = state.inFlight.filter(
        (command) => command.commandId !== action.payload
      );
      pruneDismissedActivity(state);
    },
    dismissActivity: (state, action: PayloadAction<string[]>) => {
      for (const commandId of action.payload) {
        state.dismissedActivity[commandId] = true;
      }
    },
    dismissBackgroundActivity: (state) => {
      state.isBackgroundActivityDismissed = true;
    },
    setLoadedCounts: (state, action: PayloadAction<Record<string, number>>) => {
      state.loadedCounts = action.payload;
    },
    removeLongRunningOperation: (state, action: PayloadAction<string>) => {
      delete state.operations[action.payload];
    },
  },
});

export const {
  addLongRunningOperation,
  setLongRunningOperationLockWait,
  removeLongRunningOperation,
  setInFlightCommands,
  setMainBackgroundCount,
  setQueuedBackgroundCount,
  setQueuedActivity,
  removeQueuedActivity,
  removeInFlightCommand,
  setLoadedCounts,
  dismissActivity,
  dismissBackgroundActivity,
} = longRunningOperationsSlice.actions;

export default longRunningOperationsSlice.reducer;

const NO_OPERATIONS: Record<string, ILongRunningOperation> = {};

// Tolerates a store without this slice: the toast is rendered against partial
// test stores that predate it.
const selectOperations = (
  state: Partial<Pick<RootState, "longRunningOperations">>
) => state.longRunningOperations?.operations ?? NO_OPERATIONS;

export interface ILockWaitingCommand extends ILockWait {
  commandId: string;
  loreCall: string;
  repositoryPath: string;
}

export const selectLockWaitingCommands = createSelector(
  [selectOperations],
  (operations): ILockWaitingCommand[] =>
    Object.entries(operations).flatMap(([commandId, operation]) =>
      operation.lockWait
        ? [
            {
              commandId,
              loreCall: operation.loreCall,
              repositoryPath: operation.repositoryPath,
              ...operation.lockWait,
            },
          ]
        : []
    )
);

export interface ILongRunningOperationRow {
  id: string;
  loreCall: string;
  repositoryPath: string;
  startedAt: number;
}

// Anything parked on the shared-store lock, unless a backgroundProcesses row
// already shows the read. Repository and unknown locks are the banner's;
// doubling them here would show the same wait twice for operations that
// already have their own row.
const isToastVisible = (operation: ILongRunningOperation) =>
  !operation.hasProgressRow && operation.lockWait?.kind === "shared-store";

// One row per kind and repository: Branch Explorer alone starts ~140
// revisionHistory walks per load.
export const selectLongRunningOperationRows = createSelector(
  [selectOperations],
  (operations): ILongRunningOperationRow[] => {
    const rows: Record<string, ILongRunningOperationRow> = Object.create(null);
    for (const operation of Object.values(operations)) {
      if (!isToastVisible(operation)) continue;
      const id = `${operation.loreCall}\u0000${operation.repositoryPath}`;
      const row = rows[id];
      if (!row) {
        rows[id] = {
          id,
          loreCall: operation.loreCall,
          repositoryPath: operation.repositoryPath,
          startedAt: operation.startedAt,
        };
        continue;
      }
      row.startedAt = Math.min(row.startedAt, operation.startedAt);
    }
    return Object.values(rows).sort((a, b) => a.startedAt - b.startedAt);
  }
);

export interface IActivityRows {
  // Oldest first.
  user: InFlightCommand[];
  background: InFlightCommand[];
}

// Reads and progress rows that already have a toast row of their own are left
// out, so the same command is never listed twice.
const hasOwnRow = (
  command: InFlightCommand,
  operations: Record<string, ILongRunningOperation>
) => {
  if (isProgressRowCommand(command.commandId)) return true;
  const operation = Object.hasOwn(operations, command.commandId)
    ? operations[command.commandId]
    : undefined;
  return (
    !!operation &&
    (operation.hasProgressRow || operation.lockWait?.kind === "shared-store")
  );
};

const NO_IN_FLIGHT: InFlightCommand[] = [];

export const selectInFlightCommands = (
  state: Partial<Pick<RootState, "longRunningOperations">>
) => state.longRunningOperations?.inFlight ?? NO_IN_FLIGHT;

const NO_QUEUED: InFlightCommand[] = [];

const selectQueuedActivity = (
  state: Partial<Pick<RootState, "longRunningOperations">>
) => state.longRunningOperations?.queued ?? NO_QUEUED;

export const selectKnownActivityCommands = createSelector(
  [selectInFlightCommands, selectQueuedActivity],
  (inFlight, queued): InFlightCommand[] => {
    if (queued.length === 0) return inFlight;
    const known: Record<string, true> = Object.create(null);
    for (const command of inFlight) known[command.commandId] = true;
    const pending = queued.filter((command) => !known[command.commandId]);
    if (pending.length === 0) return inFlight;
    return [...inFlight, ...pending].sort((a, b) => a.startedAt - b.startedAt);
  }
);

export const selectActivityRows = createSelector(
  [selectKnownActivityCommands, selectOperations],
  (commands, operations): IActivityRows => {
    const rows: IActivityRows = { user: [], background: [] };
    for (const command of commands) {
      if (hasOwnRow(command, operations)) continue;
      rows[command.trigger].push(command);
    }
    return rows;
  }
);

const NO_DISMISSED: Record<string, true> = Object.create(null);

const selectDismissedActivity = (
  state: Partial<Pick<RootState, "longRunningOperations">>
) => state.longRunningOperations?.dismissedActivity ?? NO_DISMISSED;

const selectIsBackgroundActivityDismissed = (
  state: Partial<Pick<RootState, "longRunningOperations">>
) => state.longRunningOperations?.isBackgroundActivityDismissed ?? false;

const withoutDismissed = (
  commands: InFlightCommand[],
  dismissed: Record<string, true>
) => {
  const visible = commands.filter((command) => !dismissed[command.commandId]);
  return visible.length === commands.length ? commands : visible;
};

export const selectVisibleActivityRows = createSelector(
  [
    selectActivityRows,
    selectDismissedActivity,
    selectIsBackgroundActivityDismissed,
  ],
  (rows, dismissed, isBackgroundDismissed): IActivityRows => ({
    user: withoutDismissed(rows.user, dismissed),
    background: isBackgroundDismissed
      ? NO_IN_FLIGHT
      : withoutDismissed(rows.background, dismissed),
  })
);

const NO_COUNTS: Record<string, number> = {};

export const selectLoadedCount = (
  state: Partial<Pick<RootState, "longRunningOperations">>,
  commandId: string
): number | undefined => {
  const counts = state.longRunningOperations?.loadedCounts ?? NO_COUNTS;
  return Object.hasOwn(counts, commandId) ? counts[commandId] : undefined;
};
