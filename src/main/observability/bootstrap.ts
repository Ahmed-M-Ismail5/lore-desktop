// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createObservabilityRuntime } from "./wiring";

import type { WindowKind } from "./types";
import type { CommandObservability } from "./wiring";

type Log = { warn(...a: unknown[]): void };

export interface ObservabilityHooks {
  loreObservability: CommandObservability | undefined;
  descriptionImageRecorder: CommandObservability | undefined;
  afterDatabaseReady(ipcMain: Electron.IpcMain): void;
  markAppReady(): void;
  markWindowShown(): void;
  watchRendererView(webContents: Electron.WebContents, kind: WindowKind): void;
  onRepositoryLoaded(root: string): void;
  onRepositoryUnloaded(root: string): void;
  beforeDatabaseClose(): void;
  afterWorkersStopped(deadlineMs?: number): Promise<void>;
}

const SHUTDOWN_DEADLINE_MS = 1500;

// Observability must never stop the app starting, running or quitting, so
// every hook swallows and logs its own failure.
export function startObservability(deps: {
  createRuntime?: typeof createObservabilityRuntime;
  logsDir: string;
  log: Log;
  confirmGrant?: () => Promise<boolean>;
}): ObservabilityHooks {
  const { log } = deps;
  const createRuntime = deps.createRuntime ?? createObservabilityRuntime;

  let runtime: ReturnType<typeof createObservabilityRuntime> | undefined;
  try {
    runtime = createRuntime({
      logsDir: deps.logsDir,
      log,
      ...(deps.confirmGrant ? { confirmGrant: deps.confirmGrant } : {}),
    });
  } catch (err) {
    log.warn("[observability] could not start", err);
  }

  function guarded(what: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      log.warn(`[observability] ${what} failed`, err);
    }
  }

  guarded("process start mark", () =>
    runtime?.markProcessStart(performance.timeOrigin)
  );

  const commandObservability = runtime
    ? { timeline: runtime.timeline, handles: runtime.handles }
    : undefined;

  return {
    loreObservability: runtime
      ? {
          timeline: runtime.timeline,
          handles: runtime.handles,
          operations: runtime.operations,
        }
      : undefined,
    descriptionImageRecorder: commandObservability,

    markAppReady() {
      guarded("app ready mark", () => runtime?.markAppReady());
    },

    markWindowShown() {
      guarded("window shown mark", () => runtime?.markWindowShown());
    },

    watchRendererView(webContents, kind) {
      guarded("renderer view watch", () =>
        runtime?.watchRendererView(webContents, kind)
      );
    },

    afterDatabaseReady(ipcMain) {
      guarded("IPC setup", () => runtime?.initIPC(ipcMain));
    },

    onRepositoryLoaded(root) {
      guarded("repository load", () => runtime?.onRepositoryLoaded(root));
    },

    onRepositoryUnloaded(root) {
      guarded("repository unload", () => runtime?.onRepositoryUnloaded(root));
    },

    // Before the database closes: a consent save arriving after it would fail.
    beforeDatabaseClose() {
      guarded("IPC teardown", () => runtime?.shutdownIPC());
    },

    async afterWorkersStopped(deadlineMs = SHUTDOWN_DEADLINE_MS) {
      try {
        await runtime?.shutdown(deadlineMs);
      } catch (err) {
        log.warn("[observability] shutdown failed", err);
      }
    },
  };
}
