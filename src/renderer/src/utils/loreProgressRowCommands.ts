// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Invoke args carry no requestId, so this is the only link from a Lore command
// back to the request whose backgroundProcesses toast row, or dialog, already
// shows it.
// Keyed by commandId (runtime-controlled ulid).
const progressRowCommands: Record<string, true> = Object.create(null);

export function isProgressRowCommand(commandId: string): boolean {
  return Object.hasOwn(progressRowCommands, commandId);
}

export function releaseProgressRowCommand(commandId: string): void {
  delete progressRowCommands[commandId];
}

// Registered before the invoke, so the command is known by the time main
// announces it. A cancelled invoke stays registered: main runs it on until
// LORE_INVOKE_END, whose handler releases it, and an earlier release could
// let a late announcement surface it as a row of its own.
export function runProgressRowCommand<T>(
  {
    commandId,
    ownsRow,
    signal,
  }: { commandId: string; ownsRow: boolean; signal: AbortSignal },
  invoke: () => Promise<T>
): Promise<T> {
  // An aborted signal makes awaitLoreInvoke skip the invoke, so main would
  // never send the LORE_INVOKE_END that releases the entry.
  if (!ownsRow || signal.aborted) return invoke();
  progressRowCommands[commandId] = true;
  return invoke().finally(() => {
    if (!signal.aborted) releaseProgressRowCommand(commandId);
  });
}
