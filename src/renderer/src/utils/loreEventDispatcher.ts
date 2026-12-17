// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// Context delivered alongside each batch, mirroring IpcLoreEventBatch minus the
// events.
export type LoreEventContext = {
  commandId: string;
  metadata?: unknown;
};

export type LoreEventHandler = (
  event: LoreEvent,
  ctx: LoreEventContext
) => void;

// Receives a whole flush, so a consumer can collapse it into one dispatch.
export type LoreEventBatchHandler = (
  events: LoreEvent[],
  ctx: LoreEventContext
) => void;

// The main process sends lore:event to the invoking renderer (event.sender.send)
// and, when expanded, the console view — never to every view. So each renderer
// gets only its relevant events, batched per flush. This dispatcher owns a
// SINGLE window.api.onLoreEvent subscription per renderer and fans batches out:
//   - to per-command handlers, one event at a time, O(1) via a commandId-keyed
//     map (they buffer locally, so per-event delivery costs nothing), and
//   - to global handlers (loreMiddleware, ConsoleContent) as the whole batch.
// This collapses N raw IPC listeners into 1 + O(1) routing. It stores handlers,
// never events, so memory can't grow with event volume — each batch is dropped
// after fan-out.

// Keyed by commandId (user/runtime-controlled ulid) — Object.create(null) so a
// commandId like "__proto__" can't corrupt lookups.
const perCommand: Record<string, Set<LoreEventHandler>> = Object.create(null);
const globalHandlers = new Set<LoreEventBatchHandler>();

let started = false;
let rawUnsubscribe: (() => void) | null = null;

// Isolate handlers from one another: a throwing handler must not skip the
// remaining handlers (per-command and global) for this batch. Log and continue.
function invokeHandler(
  handler: LoreEventHandler,
  event: LoreEvent,
  ctx: LoreEventContext
) {
  try {
    handler(event, ctx);
  } catch (error) {
    console.error("loreEventDispatcher handler threw", ctx.commandId, error);
  }
}

function invokeBatchHandler(
  handler: LoreEventBatchHandler,
  events: LoreEvent[],
  ctx: LoreEventContext
) {
  try {
    handler(events, ctx);
  } catch (error) {
    console.error("loreEventDispatcher handler threw", ctx.commandId, error);
  }
}

function ensureStarted() {
  if (started) return;
  started = true;

  rawUnsubscribe = window.api.onLoreEvent(({ commandId, events, metadata }) => {
    const ctx: LoreEventContext = { commandId, metadata };

    const set = perCommand[commandId];
    if (set) {
      // Snapshotted once, not per event (a 500-event batch would copy the set
      // 500 times), and still a snapshot so mid-batch unsubscribe is safe.
      const handlers = [...set];
      for (const event of events) {
        for (const handler of handlers) {
          invokeHandler(handler, event, ctx);
        }
      }
    }

    for (const handler of [...globalHandlers]) {
      invokeBatchHandler(handler, events, ctx);
    }
  });
}

// Subscribe to events for a single command. Returns an unsubscribe function.
export function subscribeToCommand(
  commandId: string,
  handler: LoreEventHandler
): () => void {
  ensureStarted();

  const set = (perCommand[commandId] ??= new Set());
  set.add(handler);

  return () => {
    const current = perCommand[commandId];
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      delete perCommand[commandId];
    }
  };
}

// Subscribe to batches for ALL commands. Returns an unsubscribe function.
// Used by commandId-agnostic consumers (loreMiddleware, ConsoleContent), which
// fold a whole batch into one state update.
export function subscribeGlobalBatch(
  handler: LoreEventBatchHandler
): () => void {
  ensureStarted();

  globalHandlers.add(handler);

  return () => {
    globalHandlers.delete(handler);
  };
}

// Tears down the single underlying IPC subscription and clears all handlers.
// Primarily for tests; not needed in normal renderer lifetime.
export function resetLoreEventDispatcher() {
  rawUnsubscribe?.();
  rawUnsubscribe = null;
  started = false;
  globalHandlers.clear();
  for (const key of Object.keys(perCommand)) {
    delete perCommand[key];
  }
}
