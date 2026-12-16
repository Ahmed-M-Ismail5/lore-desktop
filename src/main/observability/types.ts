// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { LoreWorkerRole, WorkerExitReason } from "@shared/loreWorker";
import type {
  IpcStepChannel,
  MetaChangeKind,
  OperationKind,
  OperationOutcome,
  OperationTrigger,
  StepName,
} from "@shared/observabilityOperations";

export const OBSERVABILITY_SCHEMA_VERSION = 1;

export type Lane =
  | "in-process"
  | "shared-worker"
  | "dedicated-worker"
  | "revision-history-worker"
  | "main-direct";
export type FilesBucket =
  | "<1k"
  | "1k-10k"
  | "10k-100k"
  | "100k-1M"
  | ">1M"
  | "unknown";
export type RevisionsBucket =
  | "<1k"
  | "1k-10k"
  | "10k-100k"
  | ">100k"
  | "unknown";
export type BranchesBucket = "<10" | "10-100" | "100-1k" | ">1k" | "unknown";
export type ViewScope = "full" | "partial" | "unknown";
export type SharedStoreUse = "yes" | "no" | "unknown";
export type CacheState = "cold" | "warm";
export type LockKind = "repository" | "sharedStore" | "unknown";

// All mark values are high-resolution epoch ms. Both processes take them in
// the same domain, performance.timeOrigin + performance.now(), and main clamps
// renderer marks to its own receive time.
export interface CommandMarks {
  enqueued?: number;
  requested?: number;
  received: number;
  dispatched?: number;
  firstEvent?: number;
  completed?: number;
  delivered?: number;
  handled?: number;
}

export interface CommandPhases {
  queueMs?: number;
  ipcMs?: number;
  policyMs?: number;
  dialogMs?: number;
  loreMs?: number;
  deliveryMs?: number;
  handlingMs?: number;
}

export interface WritePhase {
  name: string;
  durationMs: number;
}

export interface LockHolderCandidate {
  kind: "command" | "storeHandle" | "treeHandle" | "cancelledCall";
  command: string;
  lane: Lane;
  ageMs: number;
}

export interface CommandRecord {
  kind: "command";
  schemaVersion: 1;
  // ISO, from Date.now()
  timestamp: string;
  commandId: string;
  correlationId: string;
  operationId: string | null;
  command: string;
  lane: Lane;
  marks: CommandMarks;
  phases: CommandPhases;
  writePhases: WritePhase[];
  lockWaitWarned?: { atMs: number; lockKind: LockKind };
  lockHolderCandidates?: LockHolderCandidate[];
  eventCount: number;
  inFlightAtDispatch: number;
  files: FilesBucket;
  revisions: RevisionsBucket;
  branches: BranchesBucket;
  viewScope: ViewScope;
  sharedStore: SharedStoreUse;
  cache: CacheState;
  status: number;
  errorCode?: string;
  cancelled: boolean;
  refused?: boolean;
}

export interface PhaseStats {
  p50: number;
  p95: number;
  max: number;
}

export interface RevisionHistoryBurstRecord {
  kind: "revisionHistoryBurst";
  schemaVersion: 1;
  timestamp: string;
  count: number;
  peakConcurrency: number;
  durationMs: number;
  phases: Partial<Record<keyof CommandPhases, PhaseStats>>;
  files: FilesBucket;
  revisions: RevisionsBucket;
  branches: BranchesBucket;
  errors: number;
  cancelled: number;
  operationId?: string;
}

export interface JournalDropRecord {
  kind: "journalDrop";
  schemaVersion: 1;
  timestamp: string;
  dropped: number;
}

export type OperationStep =
  | { type: "step"; name: StepName; durationMs: number; startOffsetMs: number }
  | {
      type: "ipc";
      channel: IpcStepChannel;
      durationMs: number;
      startOffsetMs: number;
      ok: boolean;
    };

export interface OperationRecord {
  kind: "operation";
  schemaVersion: 1;
  timestamp: string;
  operationId: string;
  operationKind: OperationKind;
  trigger: OperationTrigger;
  // Epoch ms in main's clock.
  marks: { start: number; firstVisible?: number; settled?: number };
  firstVisibleFallback?: boolean;
  outcome: OperationOutcome;
  // Command ids only; ids not shaped like random ids become "non-opaque".
  commands: {
    started: string[];
    joined: string[];
    cached: number;
    // Ids past the per-list cap, counted rather than listed.
    droppedCommands?: number;
  };
  steps: OperationStep[];
  droppedSteps?: number;
  cause?: string;
  supersededBy?: string;
  metaKinds?: MetaChangeKind[];
  files: FilesBucket;
  revisions: RevisionsBucket;
  branches: BranchesBucket;
  viewScope: ViewScope;
  sharedStore: SharedStoreUse;
  // Absent means not measured, never zero.
  overlaps?: { stalls?: number; longTasks?: number };
}

export interface StartupRecord {
  kind: "startup";
  schemaVersion: 1;
  timestamp: string;
  marks: {
    processStart: number;
    appReady?: number;
    windowShown?: number;
    firstUsable?: number;
  };
  firstUsableScreen?: "tree" | "repositoryList";
}

export interface StateSaveSummaryRecord {
  kind: "stateSaveSummary";
  schemaVersion: 1;
  timestamp: string;
  count: number;
  // Absent when there were no samples.
  sendMs?: PhaseStats;
  stringifyMs?: PhaseStats;
  writeMs?: PhaseStats;
  sizeBucket: "<100KB" | "100KB-1MB" | "1MB-10MB" | ">10MB" | "unknown";
  reason: "quit" | "cap";
}

export interface MetaChangeCountsRecord {
  kind: "metaChangeCounts";
  schemaVersion: 1;
  timestamp: string;
  droppedOwnWrite: number;
  droppedInFlight: number;
  received: number;
}

// Local only: carries process IDs.
export type WorkerLifecycleRecord = {
  kind: "workerLifecycle";
  schemaVersion: 1;
  timestamp: string;
  role: LoreWorkerRole;
} & (
  | { event: "spawn"; pid: number; cause: string; spawnCount: number }
  | {
      event: "exit";
      // Absent when the worker exited before it spawned.
      pid?: number;
      exitCode: number;
      reason: WorkerExitReason;
      lifetimeMs: number;
      // Commands the worker still ran that nobody had cancelled.
      commandsLost: number;
    }
);

export type ProcessRole =
  | "main"
  | "renderer"
  | "gpu"
  | "network"
  | "utility"
  | LoreWorkerRole;

// Sizes in KB, as Electron reports them.
export interface ProcessSampleEntry {
  role: ProcessRole;
  pid: number;
  cpuPercent: number;
  workingSetKB: number;
  peakWorkingSetKB: number;
  // Windows only: the process's commit.
  privateBytesKB?: number;
}

// Local only: carries process IDs.
export interface ProcessSampleRecord {
  kind: "processSample";
  schemaVersion: 1;
  timestamp: string;
  processCount: number;
  mainHeapUsedBytes: number;
  processes: ProcessSampleEntry[];
}

// Oldest first and capped; total still counts every entry.
export interface InFlightCommandSnapshot {
  command: string;
  lane: Lane;
  // waiting: dispatched with no event yet, so in the SDK, on a lock or on the server.
  phase: "queued" | "waiting" | "streaming";
  ageMs: number;
  lockWaitWarned: boolean;
}

export interface CommandsInFlightSnapshot {
  total: number;
  commands: InFlightCommandSnapshot[];
}

export interface OpenOperationSnapshot {
  operationKind: OperationKind;
  trigger: OperationTrigger;
  ageMs: number;
}

export interface OpenOperationsSnapshot {
  total: number;
  operations: OpenOperationSnapshot[];
}

export interface FreezeContext {
  commandsInFlight: CommandsInFlightSnapshot;
  openOperations: OpenOperationsSnapshot;
}

// Local only, until remote reporting of freezes is designed.
export interface MainStallRecord extends FreezeContext {
  kind: "mainStall";
  schemaVersion: 1;
  timestamp: string;
  lateMs: number;
  thresholdMs: number;
  // Event-loop delay since the previous mainStall record.
  loopDelayMaxMs: number;
  loopDelayP99Ms: number;
  // Stalls not recorded since the previous record, because of the rate cap.
  suppressed: number;
}

// "console" is the embedded console panel, recorded only by processGone.
export type WindowKind = "main" | "about" | "console" | "other";

// Local only, until remote reporting of freezes is designed.
export type WindowUnresponsiveRecord = {
  kind: "windowUnresponsive";
  schemaVersion: 1;
  timestamp: string;
  windowKind: WindowKind;
} & (
  | ({ event: "unresponsive" } & FreezeContext)
  | {
      event:
        | "responsive"
        | "stillUnresponsiveAtQuit"
        | "closedWhileUnresponsive";
      durationMs: number;
    }
);

// Local only, like the other freeze records. One minute of the window's own
// long tasks over thresholdMs, which is above the browser's 50 ms long-task floor.
export interface RendererLongTasksRecord {
  kind: "rendererLongTasks";
  schemaVersion: 1;
  timestamp: string;
  windowKind: WindowKind;
  thresholdMs: number;
  count: number;
  totalMs: number;
  longestMs: number;
  duringOperations: Partial<Record<OperationKind, number>>;
}

// Local only, until remote reporting of process loss is designed.
export interface ProcessGoneRecord {
  kind: "processGone";
  schemaVersion: 1;
  timestamp: string;
  processRole: ProcessRole;
  // Renderers only.
  windowKind?: WindowKind;
  reason: Electron.RenderProcessGoneDetails["reason"];
  exitCode: number;
  clean: boolean;
  // The manager had asked a worker of this role to exit.
  expectedExit: boolean;
}

export interface WatchedCommandDetails {
  lockHolderCandidates: LockHolderCandidate[];
  files: FilesBucket;
  revisions: RevisionsBucket;
  branches: BranchesBucket;
}

export interface WatchedCommand {
  token: object;
  command: string;
  lane: Lane;
  longRunning: boolean;
  dialogOpen: boolean;
  // Excludes time a renderer dialog was open; wallMs does not.
  ageMs: number;
  wallMs: number;
  phase: InFlightCommandSnapshot["phase"];
  eventCount: number;
  // Absent until the first event.
  sinceLastEventMs?: number;
  // The closed dialog that ageMs leaves out, on the timeline's clock.
  closedDialog?: { start: number; end: number };
  lockWaitWarned?: { atMs: number; lockKind: LockKind };
  details(): WatchedCommandDetails;
}

export type StuckLevel = 1 | 2 | 4;

interface CommandWaitContext extends WatchedCommandDetails {
  schemaVersion: 1;
  timestamp: string;
  command: string;
  lane: Lane;
  thresholdMs: number;
  // Excludes time a renderer dialog was open and time the machine slept;
  // wallMs excludes neither.
  ageMs: number;
  wallMs: number;
  // Time the machine slept while this command was in flight.
  sleptMs: number;
  phase: InFlightCommandSnapshot["phase"];
  // Tells a read still streaming from one that went quiet after its first event.
  eventCount: number;
  // Absent until the first event.
  sinceLastEventMs?: number;
  lockWaitWarned?: { atMs: number; lockKind: LockKind };
}

// Local only, until remote reporting of stuck commands is designed.
export interface StuckCommandRecord extends CommandWaitContext {
  kind: "stuckCommand";
  level: StuckLevel;
}

// Local only, like stuckCommand. A command still in flight at quit.
export interface UnfinishedCommandRecord extends CommandWaitContext {
  kind: "unfinishedCommand";
  // The highest stuck level recorded before quit, if any.
  highestLevel?: StuckLevel;
}

// Local only, like stuckCommand. A command an instance that ended without a
// clean quit still had in flight, found at the next launch.
export interface AbandonedCommandRecord {
  kind: "abandonedCommand";
  schemaVersion: 1;
  timestamp: string;
  command: string;
  lane: Lane;
  phase: InFlightCommandSnapshot["phase"];
  // Excludes time a renderer dialog was open and time the machine slept, as of
  // the last watchdog tick.
  ageMs: number;
  // Epoch ms.
  startedAt: number;
  lockWaitWarned: boolean;
  highestLevel?: StuckLevel;
  // The in-flight file's last write, so up to one watchdog tick early.
  previousSessionEndedApproxAt: string;
  // Newer commands left out of the file to keep it under its size cap; on the
  // first record from that file only.
  truncated?: number;
}

export type ObservabilityRecord =
  | CommandRecord
  | RevisionHistoryBurstRecord
  | JournalDropRecord
  | OperationRecord
  | StartupRecord
  | StateSaveSummaryRecord
  | MetaChangeCountsRecord
  | WorkerLifecycleRecord
  | ProcessSampleRecord
  | MainStallRecord
  | WindowUnresponsiveRecord
  | RendererLongTasksRecord
  | StuckCommandRecord
  | UnfinishedCommandRecord
  | AbandonedCommandRecord
  | ProcessGoneRecord;

export interface JournalSink {
  append(entry: object): void;
}
