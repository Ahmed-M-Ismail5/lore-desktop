// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export const IN_FLIGHT_REVEAL_MS = 3000;
export const IN_FLIGHT_PUSH_INTERVAL_MS = 1000;
const MAX_COMMANDS = 200;
export const MAX_LOCK_HOLDERS = 5;

export type InFlightPhase =
  | "queued"
  | "waitingForLock"
  | "working"
  | "showingResults";

export type InFlightTrigger = "user" | "background";

export interface InFlightLockHolder {
  command: string;
  trigger: InFlightTrigger;
  startedAt: number;
}

export interface InFlightCommand {
  commandId: string;
  command: string;
  repositoryPath: string;
  phase: InFlightPhase;
  trigger: InFlightTrigger;
  cancellable: boolean;
  // Epoch ms.
  startedAt: number;
  // Desktop's own commands on the same repository that may hold the lock;
  // only set while this command waits for it.
  lockHolders?: InFlightLockHolder[];
}

// An empty list means nothing is long-running any more.
export interface InFlightSummary {
  commands: InFlightCommand[];
  backgroundCount: number;
}

const PHASES: Record<InFlightPhase, true> = {
  queued: true,
  waitingForLock: true,
  working: true,
  showingResults: true,
};

const isPhase = (value: unknown): value is InFlightPhase =>
  typeof value === "string" && Object.hasOwn(PHASES, value);

const isTrigger = (value: unknown): value is InFlightTrigger =>
  value === "user" || value === "background";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseHolder(raw: unknown): InFlightLockHolder | undefined {
  if (!isRecord(raw)) return undefined;
  const { command, trigger, startedAt } = raw;
  if (
    typeof command !== "string" ||
    !isTrigger(trigger) ||
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt)
  ) {
    return undefined;
  }
  return { command, trigger, startedAt };
}

function parseCommand(raw: unknown): InFlightCommand | undefined {
  if (!isRecord(raw)) return undefined;
  const {
    commandId,
    command,
    repositoryPath,
    phase,
    trigger,
    cancellable,
    startedAt,
    lockHolders,
  } = raw;
  if (
    typeof commandId !== "string" ||
    typeof command !== "string" ||
    typeof repositoryPath !== "string" ||
    !isPhase(phase) ||
    !isTrigger(trigger) ||
    typeof cancellable !== "boolean" ||
    typeof startedAt !== "number" ||
    !Number.isFinite(startedAt)
  ) {
    return undefined;
  }
  const parsed: InFlightCommand = {
    commandId,
    command,
    repositoryPath,
    phase,
    trigger,
    cancellable,
    startedAt,
  };
  if (Array.isArray(lockHolders)) {
    parsed.lockHolders = lockHolders
      .slice(0, MAX_LOCK_HOLDERS)
      .map(parseHolder)
      .filter((holder): holder is InFlightLockHolder => holder !== undefined);
  }
  return parsed;
}

// The renderer treats the push as untrusted: anything malformed is dropped.
export function parseInFlightSummary(raw: unknown): InFlightSummary {
  if (!isRecord(raw) || !Array.isArray(raw.commands)) {
    return { commands: [], backgroundCount: 0 };
  }
  const commands = raw.commands
    .slice(0, MAX_COMMANDS)
    .map(parseCommand)
    .filter((command): command is InFlightCommand => command !== undefined);
  const { backgroundCount } = raw;
  return {
    commands,
    backgroundCount:
      typeof backgroundCount === "number" &&
      Number.isSafeInteger(backgroundCount) &&
      backgroundCount > 0
        ? backgroundCount
        : 0,
  };
}
