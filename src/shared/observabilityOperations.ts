// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export const OPERATION_KINDS = [
  "openRepository",
  "selectFile",
  "expandFolder",
  "switchBranch",
  "sync",
  "commit",
  "backgroundRefresh",
  "branchesList",
  "historyList",
  "branchExplorer",
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

// Main abandons an operation that stays open this long; the renderer stops
// counting it as open at the same point.
export const OPERATION_READ_TIMEOUT_MS = 120_000;
export const OPERATION_WRITE_TIMEOUT_MS = 900_000;
const WRITE_OPERATION_KINDS = [
  "switchBranch",
  "sync",
  "commit",
] as const satisfies readonly OperationKind[];

export const OPERATION_TRIGGERS = [
  "user",
  "fsChange",
  "metaChange",
  "postWrite",
  "startup",
  "plugin",
  "timer",
] as const;
export type OperationTrigger = (typeof OPERATION_TRIGGERS)[number];

// A name is listed only once code records it, because the docs data list
// promises every name here; adding one also bumps the data list's version.
export const STEP_NAMES = [] as const satisfies readonly string[];
export type StepName = (typeof STEP_NAMES)[number];

export const IPC_STEP_CHANNELS = [
  "loadRepositoryFile",
  "getRepositoryFs",
  "getActiveViewRules",
  "loadRepository",
  "normalizeRepositoryPath",
  "getPathBasename",
  "removeTempFile",
] as const;
export type IpcStepChannel = (typeof IPC_STEP_CHANNELS)[number];

export const META_CHANGE_KINDS = [
  "config",
  "lock",
  "view",
  "identity",
  "other",
] as const;
export type MetaChangeKind = (typeof META_CHANGE_KINDS)[number];

export const OPERATION_OUTCOMES = [
  "ok",
  "error",
  "cancelled",
  "superseded",
  "abandoned",
] as const;
export type OperationOutcome = (typeof OPERATION_OUTCOMES)[number];

function guardFor<T extends string>(values: readonly T[]) {
  return (x: unknown): x is T =>
    typeof x === "string" && (values as readonly string[]).includes(x);
}

export const isOperationKind = guardFor(OPERATION_KINDS);
export const isOperationTrigger = guardFor(OPERATION_TRIGGERS);
export const isStepName = guardFor(STEP_NAMES);
export const isIpcStepChannel = guardFor(IPC_STEP_CHANNELS);
export const isMetaChangeKind = guardFor(META_CHANGE_KINDS);
export const isWriteOperationKind = guardFor(WRITE_OPERATION_KINDS);
