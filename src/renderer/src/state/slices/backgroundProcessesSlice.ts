// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice } from "@reduxjs/toolkit";

import type { PayloadAction } from "@reduxjs/toolkit";
import type {
  ProgressCountKind,
  SyncProgress,
} from "@renderer/utils/syncProgress";

export enum ProcessStatus {
  RUNNING = "running",
  SUCCESS = "success",
  FAILED = "failed",
}

export interface IBackgroundProcess {
  id: string;
  baseType: string;
  status: ProcessStatus;
  messageKey?: string;
  messageParams?: Record<string, string>;
  errorMessage?: string;
  // Phase and percentage of a long sync, absent for operations that report no
  // progress. Plain data only — the row is mirrored to the console over IPC.
  progress?: SyncProgress;
  // Will stream its own progress, so it must never share a row even before
  // the first progress value lands.
  reportsProgress?: boolean;
  // Held out of the toast until the operation has run long enough to be worth
  // showing (see backgroundProcessesMiddleware); then cleared.
  isDeferred?: boolean;
  // Per-request counts for requests counting the same items; kept after a
  // request settles so the shown count can't drop.
  requestCounts?: Record<string, number>;
  // Kept on screen briefly after its last request settled, so a follow-up
  // request (the next revisions page) continues it instead of a new toast.
  isLingering?: boolean;
  // Epoch ms, set by the middleware for running rows; the toast derives the
  // elapsed time from it rather than having it dispatched.
  startedAt?: number;
  // Every requestId this row stands for, `id` (the first one) included. See
  // addBackgroundProcess for why concurrent requests share a row.
  requestIds: string[];
}

export interface IInitialStateType {
  processes: IBackgroundProcess[];
  isExpanded: boolean;
}

// Not bound to the open repo: a repo switch must not drop a failed clone's row.
const REPOSITORY_INDEPENDENT_TYPES = new Set(["lore/repositoryClone"]);

// Count rows that stay collapsed while counting; a revisions page is a
// concurrent local + remote pair on one row.
const COUNT_AGGREGATING_TYPES = new Set([
  "lore/revisionHistory",
  "lore/fileStage",
  "lore/fileUnstage",
]);

export const initialState: IInitialStateType = {
  processes: [],
  isExpanded: true,
};

const BackgroundProcessesSlice = createSlice({
  name: "backgroundProcessesSlice",
  initialState,
  reducers: {
    addBackgroundProcess: (
      state,
      action: PayloadAction<Omit<IBackgroundProcess, "requestIds">>
    ) => {
      const {
        id,
        baseType,
        status,
        errorMessage,
        progress,
        messageParams,
        reportsProgress,
        isDeferred,
      } = action.payload;
      if (state.processes.some((process) => process.requestIds.includes(id))) {
        return;
      }
      const aggregatesCounts = COUNT_AGGREGATING_TYPES.has(baseType);
      // Two components can dispatch the same thunk in one tick — the Branches
      // tab and the header's branch switcher both fetch the branch list on
      // mount — and rows are keyed per requestId, so the toast would stack two
      // identical rows for the whole fetch. Collapse them into one row per
      // (operation, message, status, error); distinct errors still get their own row.
      const collapseInto = state.processes.find(
        (process) =>
          // Collapsing assumes the duplicates are interchangeable. A row that
          // streams its own progress is not: two concurrent switches would
          // interleave their percentages into one bar.
          (aggregatesCounts ||
            (!progress &&
              !process.progress &&
              !reportsProgress &&
              !process.reportsProgress)) &&
          // A row that names its subject (clone of a given repo) is distinct.
          !messageParams &&
          !process.messageParams &&
          process.baseType === baseType &&
          process.messageKey === action.payload.messageKey &&
          process.status === status &&
          process.errorMessage === errorMessage
      );
      if (collapseInto) {
        collapseInto.requestIds.push(id);
        // A request that wants to be seen right away reveals the row it joins.
        if (!isDeferred) delete collapseInto.isDeferred;
        // Joining a lingering row starts the next page: same toast, new count
        // and new elapsed time.
        if (collapseInto.isLingering) {
          delete collapseInto.isLingering;
          delete collapseInto.requestCounts;
          delete collapseInto.progress;
          if (action.payload.startedAt !== undefined) {
            collapseInto.startedAt = action.payload.startedAt;
          }
        }
        return;
      }
      state.processes.push({ ...action.payload, requestIds: [id] });
    },
    setBackgroundProcessProgress: (
      state,
      action: PayloadAction<{ id: string; progress: SyncProgress }>
    ) => {
      // Reported by requestId, which a collapsed row holds among several, and
      // which no row holds at all once the operation has settled.
      const target = state.processes.find((process) =>
        process.requestIds.includes(action.payload.id)
      );
      if (!target) return;
      target.progress = action.payload.progress;
    },
    // Sums across a collapsed row's requests; a different count kind (an inner
    // stage reporting into its commit) starts over.
    addBackgroundProcessCount: (
      state,
      action: PayloadAction<{
        id: string;
        delta: number;
        countKind: ProgressCountKind;
      }>
    ) => {
      const { id, delta, countKind } = action.payload;
      const target = state.processes.find((process) =>
        process.requestIds.includes(id)
      );
      if (!target) return;
      const previous =
        target.progress?.countKind === countKind
          ? (target.progress.processed ?? 0)
          : 0;
      target.progress = {
        phase: "writing",
        processed: previous + delta,
        countKind,
      };
    },
    // Requests counting the same items (a page read locally and from the
    // server) show the highest count, not the sum.
    setBackgroundProcessRequestCount: (
      state,
      action: PayloadAction<{
        id: string;
        count: number;
        countKind: ProgressCountKind;
      }>
    ) => {
      const { id, count, countKind } = action.payload;
      const target = state.processes.find((process) =>
        process.requestIds.includes(id)
      );
      if (!target) return;
      target.requestCounts = { ...target.requestCounts, [id]: count };
      target.progress = {
        phase: "writing",
        processed: Math.max(...Object.values(target.requestCounts)),
        countKind,
      };
    },
    revealBackgroundProcess: (state, action: PayloadAction<{ id: string }>) => {
      const target = state.processes.find((process) =>
        process.requestIds.includes(action.payload.id)
      );
      if (target) delete target.isDeferred;
    },
    removeBackgroundProcess: (
      state,
      action: PayloadAction<{ id: string; linger?: boolean }>
    ) => {
      // A collapsed row outlives every request but the last, so a fast
      // duplicate settling first can't clear the row a slower one still needs.
      for (const process of state.processes) {
        if (process.requestIds.includes(action.payload.id)) {
          process.requestIds = process.requestIds.filter(
            (requestId) => requestId !== action.payload.id
          );
          if (action.payload.linger && process.requestIds.length === 0) {
            process.isLingering = true;
          }
        }
      }
      state.processes = state.processes.filter(
        (process) => process.requestIds.length > 0 || process.isLingering
      );
    },
    // No-op when a new request picked the row back up in the meantime.
    dropLingeringBackgroundProcess: (
      state,
      action: PayloadAction<{ rowId: string }>
    ) => {
      state.processes = state.processes.filter(
        (process) =>
          !(process.id === action.payload.rowId && process.isLingering)
      );
    },
    setExpanded: (state, action: PayloadAction<boolean>) => {
      state.isExpanded = action.payload;
    },
    clearAllProcesses: (state) => {
      state.processes = state.processes.filter((process) =>
        REPOSITORY_INDEPENDENT_TYPES.has(process.baseType)
      );
      state.isExpanded = initialState.isExpanded;
    },
  },
});

export const {
  addBackgroundProcess,
  setBackgroundProcessProgress,
  addBackgroundProcessCount,
  setBackgroundProcessRequestCount,
  revealBackgroundProcess,
  removeBackgroundProcess,
  dropLingeringBackgroundProcess,
  setExpanded,
  clearAllProcesses,
} = BackgroundProcessesSlice.actions;
export default BackgroundProcessesSlice.reducer;
