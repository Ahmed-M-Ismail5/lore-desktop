// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createRendererLongTasks } from "../rendererLongTasks";

describe("renderer long tasks", () => {
  it("longtask: records the minute with the sender's window kind", () => {
    const emit = vi.fn();
    const sender = { id: 7 };
    const kindOfSender = vi.fn(() => "main" as const);
    const longTasks = createRendererLongTasks({
      emit,
      nowIso: () => "2026-12-12T00:00:00.000Z",
      kindOfSender,
    });
    longTasks.add(sender, {
      count: 2,
      totalMs: 700,
      longestMs: 450,
      duringOperations: { branchExplorer: 2 },
    });
    expect(kindOfSender).toHaveBeenCalledWith(sender);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith({
      kind: "rendererLongTasks",
      schemaVersion: 1,
      timestamp: "2026-12-12T00:00:00.000Z",
      windowKind: "main",
      thresholdMs: 200,
      count: 2,
      totalMs: 700,
      longestMs: 450,
      duringOperations: { branchExplorer: 2 },
    });
  });
});
