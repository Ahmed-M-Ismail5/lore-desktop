// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The dispatcher is the contract boundary for the batched wire payload: it
// unpacks { commandId, events[] } and fans out two different ways — per-command
// handlers one event at a time, global handlers the whole batch. These cover
// that split, since awaitLoreInvoke's tests mock this module out entirely.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetLoreEventDispatcher,
  subscribeGlobalBatch,
  subscribeToCommand,
} from "./loreEventDispatcher";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { IpcLoreEventBatch } from "@shared/invoke";

const ev = (tag: string): LoreEvent =>
  ({ tag, data: {} }) as unknown as LoreEvent;

describe("loreEventDispatcher", () => {
  // Captures the single raw onLoreEvent listener so tests can push batches.
  let deliver: (batch: IpcLoreEventBatch) => void;
  let rawUnsubscribe: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetLoreEventDispatcher();
    rawUnsubscribe = vi.fn();
    window.api = {
      onLoreEvent: vi.fn((cb) => {
        deliver = (batch) => cb(batch);
        return rawUnsubscribe;
      }),
    } as unknown as typeof window.api;
  });

  it("delivers a batch to per-command handlers one event at a time, in order", () => {
    const seen: string[] = [];
    subscribeToCommand("cmd-1", (event) => seen.push(event.tag as string));

    deliver({ commandId: "cmd-1", events: [ev("a"), ev("b"), ev("c")] });

    expect(seen).toEqual(["a", "b", "c"]);
  });

  it("delivers the whole batch to global handlers in one call", () => {
    const calls: LoreEvent[][] = [];
    subscribeGlobalBatch((events) => calls.push(events));

    deliver({ commandId: "cmd-1", events: [ev("a"), ev("b")] });

    expect(calls).toHaveLength(1);
    expect(calls[0].map((e) => e.tag)).toEqual(["a", "b"]);
  });

  it("routes per-command handlers by commandId only", () => {
    const mine: string[] = [];
    const theirs: string[] = [];
    subscribeToCommand("cmd-1", (e) => mine.push(e.tag as string));
    subscribeToCommand("cmd-2", (e) => theirs.push(e.tag as string));

    deliver({ commandId: "cmd-1", events: [ev("a")] });

    expect(mine).toEqual(["a"]);
    expect(theirs).toEqual([]);
  });

  it("passes commandId and metadata through as context", () => {
    const ctxs: unknown[] = [];
    subscribeGlobalBatch((_e, ctx) => ctxs.push(ctx));

    deliver({
      commandId: "cmd-9",
      events: [ev("a")],
      metadata: { repositoryId: "repo-1" },
    });

    expect(ctxs).toEqual([
      { commandId: "cmd-9", metadata: { repositoryId: "repo-1" } },
    ]);
  });

  it("keeps delivering after a handler throws", () => {
    const survived: string[] = [];
    subscribeToCommand("cmd-1", () => {
      throw new Error("per-command boom");
    });
    subscribeToCommand("cmd-1", (e) => survived.push(e.tag as string));
    const globalSeen: LoreEvent[][] = [];
    subscribeGlobalBatch(() => {
      throw new Error("global boom");
    });
    subscribeGlobalBatch((events) => globalSeen.push(events));
    vi.spyOn(console, "error").mockImplementation(() => {});

    deliver({ commandId: "cmd-1", events: [ev("a"), ev("b")] });

    expect(survived).toEqual(["a", "b"]);
    expect(globalSeen).toHaveLength(1);
  });

  // The handler set is snapshotted once per batch; unsubscribing mid-batch must
  // not corrupt the iteration.
  it("tolerates a handler unsubscribing mid-batch", () => {
    const seen: string[] = [];
    const off = subscribeToCommand("cmd-1", (e) => {
      seen.push(e.tag as string);
      off();
    });

    expect(() =>
      deliver({ commandId: "cmd-1", events: [ev("a"), ev("b")] })
    ).not.toThrow();
    expect(seen).toEqual(["a", "b"]);
  });

  it("stops delivering to an unsubscribed handler on the next batch", () => {
    const seen: string[] = [];
    const off = subscribeToCommand("cmd-1", (e) => seen.push(e.tag as string));

    deliver({ commandId: "cmd-1", events: [ev("a")] });
    off();
    deliver({ commandId: "cmd-1", events: [ev("b")] });

    expect(seen).toEqual(["a"]);
  });

  it("opens exactly one raw IPC subscription across many subscribers", () => {
    subscribeToCommand("cmd-1", () => {});
    subscribeToCommand("cmd-2", () => {});
    subscribeGlobalBatch(() => {});

    expect(window.api.onLoreEvent).toHaveBeenCalledTimes(1);
  });

  it("delivers an empty batch without invoking per-command handlers", () => {
    const seen: string[] = [];
    subscribeToCommand("cmd-1", (e) => seen.push(e.tag as string));
    const globalSeen: LoreEvent[][] = [];
    subscribeGlobalBatch((events) => globalSeen.push(events));

    deliver({ commandId: "cmd-1", events: [] });

    expect(seen).toEqual([]);
    expect(globalSeen).toEqual([[]]);
  });
});
