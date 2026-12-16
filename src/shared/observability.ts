// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type {
  IpcStepChannel,
  MetaChangeKind,
  OperationKind,
  OperationTrigger,
  StepName,
} from "./observabilityOperations";

export type ObservabilityConsentChoice = "granted" | "denied";

// Bump when the list of collected data changes: a stored choice made against an
// older list no longer counts, so the user is asked again.
export const OBSERVABILITY_DATA_LIST_VERSION = 2;

export interface ObservabilityCapabilities {
  remote: boolean;
}

export interface ObservabilityConsentState {
  choice?: ObservabilityConsentChoice;
  dataListVersion?: number;
  needsPrompt: boolean;
}

// saved is false when the choice was not stored, including a grant the user
// declined in the native confirmation.
export interface ObservabilityConsentSetResult {
  state: ObservabilityConsentState;
  saved: boolean;
  // The grant was not confirmed (native dialog declined, or superseded by a
  // deny); a deliberate refusal, not a save failure.
  declined?: boolean;
}

// Renderer -> main payloads over observability:record. These are the intended
// shapes only: the sender is untrusted, so main validates every field.
export interface CommandHandledPayload {
  kind: "commandHandled";
  commandId: string;
  // High-resolution epoch ms: performance.timeOrigin + performance.now().
  handledAt: number;
}

export interface RepositoryContextPayload {
  kind: "repositoryContext";
  fileCount?: number;
  headRevision?: number;
  branchCount?: number;
}

// key is the renderer's own random id (/^[0-9A-Za-z_-]{1,64}$/), usable at
// once; record payloads and cause name operations by it, and main records the
// id it mints instead.
export interface ObservabilityOperationOpenRequest {
  key: string;
  kind: OperationKind;
  trigger: OperationTrigger;
  cause?: string;
  metaKinds?: MetaChangeKind[];
}

// Epoch marks (at) are performance.timeOrigin + performance.now().
export type ObservabilityRecordPayload =
  | CommandHandledPayload
  | RepositoryContextPayload
  | {
      kind: "operationStep";
      operationId: string;
      step:
        | {
            type: "step";
            name: StepName;
            durationMs: number;
            startOffsetMs: number;
          }
        | {
            type: "ipc";
            channel: IpcStepChannel;
            durationMs: number;
            startOffsetMs: number;
            ok: boolean;
          };
    }
  | { kind: "operationJoined"; operationId: string; commandId: string }
  | { kind: "operationCached"; operationId: string }
  | {
      kind: "operationFirstVisible";
      operationId: string;
      at: number;
      fallback: boolean;
    }
  | {
      kind: "operationSettled";
      operationId: string;
      outcome: "ok" | "error" | "cancelled";
      at: number;
    }
  | { kind: "operationSuperseded"; operationId: string; by: string }
  | { kind: "firstUsable"; at: number; screen: "tree" | "repositoryList" }
  | { kind: "stateSaveSend"; sendMs: number }
  | {
      kind: "metaChange";
      outcome: "received" | "droppedOwnWrite" | "droppedInFlight";
    }
  | LongTasksPayload;

export const LONG_TASK_THRESHOLD_MS = 200;

// One minute of renderer long tasks over LONG_TASK_THRESHOLD_MS, in whole ms; duringOperations
// counts, per kind, the long tasks seen while an operation of that kind was open.
export interface LongTasksPayload {
  kind: "longTasks";
  count: number;
  totalMs: number;
  longestMs: number;
  duringOperations: Partial<Record<OperationKind, number>>;
}

// Only the dedicated consent path may write these; the generic app-settings
// save strips them, because plugins share window.api.
export const OBSERVABILITY_CONSENT_SETTING_KEYS = [
  "observabilityConsent",
  "observabilityDataListVersion",
] as const;
