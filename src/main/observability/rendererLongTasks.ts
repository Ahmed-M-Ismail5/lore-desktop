// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LONG_TASK_THRESHOLD_MS } from "@shared/observability";

import { OBSERVABILITY_SCHEMA_VERSION } from "./types";

import type { LongTasksMinute } from "./recordIPC";
import type { RendererLongTasksRecord, WindowKind } from "./types";

export function createRendererLongTasks(deps: {
  emit(r: RendererLongTasksRecord): void;
  nowIso(): string;
  kindOfSender(sender: unknown): WindowKind;
}) {
  return {
    add(sender: unknown, minute: LongTasksMinute): void {
      deps.emit({
        kind: "rendererLongTasks",
        schemaVersion: OBSERVABILITY_SCHEMA_VERSION,
        timestamp: deps.nowIso(),
        windowKind: deps.kindOfSender(sender),
        thresholdMs: LONG_TASK_THRESHOLD_MS,
        count: minute.count,
        totalMs: minute.totalMs,
        longestMs: minute.longestMs,
        duringOperations: { ...minute.duringOperations },
      });
    },
  };
}
