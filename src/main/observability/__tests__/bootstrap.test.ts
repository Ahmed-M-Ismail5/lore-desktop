// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { startObservability } from "../bootstrap";

import type { createObservabilityRuntime } from "../wiring";

// The real runtime opens a journal and loads the SDK; these tests only check
// how the hooks forward to it.
vi.mock("../wiring", () => ({ createObservabilityRuntime: vi.fn() }));

type Runtime = ReturnType<typeof createObservabilityRuntime>;

function fakeRuntime() {
  return {
    timeline: { id: "timeline" },
    handles: { id: "handles" },
    operations: { id: "operations" },
    markProcessStart: vi.fn(),
    markAppReady: vi.fn(),
    markWindowShown: vi.fn(),
    watchRendererView: vi.fn(),
    initIPC: vi.fn(),
    onRepositoryLoaded: vi.fn(),
    onRepositoryUnloaded: vi.fn(),
    shutdownIPC: vi.fn(),
    shutdown: vi.fn(async () => {}),
  };
}

let runtime: ReturnType<typeof fakeRuntime>;
let createRuntime: ReturnType<typeof vi.fn>;
let log: { warn: ReturnType<typeof vi.fn> };

function start(confirmGrant?: () => Promise<boolean>) {
  return startObservability({
    createRuntime:
      createRuntime as unknown as typeof createObservabilityRuntime,
    logsDir: "/logs",
    log,
    confirmGrant,
  });
}

beforeEach(() => {
  runtime = fakeRuntime();
  createRuntime = vi.fn(() => runtime as unknown as Runtime);
  log = { warn: vi.fn() };
});

describe("startObservability", () => {
  it("exposes the runtime's timeline and handles to both recorders", () => {
    const hooks = start();
    const expected = { timeline: runtime.timeline, handles: runtime.handles };
    expect(hooks.loreObservability).toEqual({
      ...expected,
      operations: runtime.operations,
    });
    expect(hooks.descriptionImageRecorder).toEqual(expected);
  });

  it("marks the process start from performance.timeOrigin", () => {
    start();
    expect(runtime.markProcessStart).toHaveBeenCalledTimes(1);
    expect(runtime.markProcessStart).toHaveBeenCalledWith(
      performance.timeOrigin
    );
  });

  it("forwards the app-ready and window-shown marks", () => {
    const hooks = start();
    hooks.markAppReady();
    hooks.markWindowShown();
    expect(runtime.markAppReady).toHaveBeenCalledTimes(1);
    expect(runtime.markWindowShown).toHaveBeenCalledTimes(1);
  });

  it("forwards an embedded view to watch with its kind", () => {
    const webContents = {} as Electron.WebContents;
    start().watchRendererView(webContents, "console");
    expect(runtime.watchRendererView).toHaveBeenCalledWith(
      webContents,
      "console"
    );
  });

  it("forwards confirmGrant and the logs directory to the runtime", () => {
    const confirmGrant = vi.fn(async () => true);
    start(confirmGrant);
    expect(createRuntime).toHaveBeenCalledWith({
      logsDir: "/logs",
      log,
      confirmGrant,
    });
  });

  it("leaves the runtime's default confirmer when none is given", () => {
    start();
    expect(createRuntime.mock.calls[0][0]).not.toHaveProperty("confirmGrant");
  });

  it("initialises IPC with the given ipcMain once the database is ready", () => {
    const ipcMain = {} as Electron.IpcMain;
    start().afterDatabaseReady(ipcMain);
    expect(runtime.initIPC).toHaveBeenCalledWith(ipcMain);
  });

  it("forwards the repository root on load and unload", () => {
    const hooks = start();
    hooks.onRepositoryLoaded("/repo");
    hooks.onRepositoryUnloaded("/repo");
    expect(runtime.onRepositoryLoaded).toHaveBeenCalledWith("/repo");
    expect(runtime.onRepositoryUnloaded).toHaveBeenCalledWith("/repo");
  });

  it("tears down IPC before the database closes, swallowing a throw", () => {
    runtime.shutdownIPC.mockImplementation(() => {
      throw new Error("boom");
    });
    const hooks = start();
    expect(() => hooks.beforeDatabaseClose()).not.toThrow();
    expect(runtime.shutdownIPC).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalled();
  });

  it("swallows a throw from every synchronous hook", () => {
    for (const fn of [
      runtime.initIPC,
      runtime.onRepositoryLoaded,
      runtime.onRepositoryUnloaded,
      runtime.markProcessStart,
      runtime.markAppReady,
      runtime.markWindowShown,
      runtime.watchRendererView,
    ]) {
      fn.mockImplementation(() => {
        throw new Error("boom");
      });
    }
    const hooks = start();
    expect(() =>
      hooks.afterDatabaseReady({} as Electron.IpcMain)
    ).not.toThrow();
    expect(() => hooks.onRepositoryLoaded("/repo")).not.toThrow();
    expect(() => hooks.onRepositoryUnloaded("/repo")).not.toThrow();
    expect(() => hooks.markAppReady()).not.toThrow();
    expect(() => hooks.markWindowShown()).not.toThrow();
    expect(() =>
      hooks.watchRendererView({} as Electron.WebContents, "console")
    ).not.toThrow();
  });

  it("shuts the runtime down with the deadline after the workers stop", async () => {
    await start().afterWorkersStopped(1500);
    expect(runtime.shutdown).toHaveBeenCalledWith(1500);
  });

  it("resolves when the runtime's shutdown rejects", async () => {
    runtime.shutdown.mockRejectedValue(new Error("boom"));
    await expect(start().afterWorkersStopped(1500)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalled();
  });

  it("starts no-op hooks when the runtime cannot be created", async () => {
    createRuntime.mockImplementation(() => {
      throw new Error("boom");
    });
    const hooks = start();
    expect(hooks.loreObservability).toBeUndefined();
    expect(hooks.descriptionImageRecorder).toBeUndefined();
    expect(() =>
      hooks.afterDatabaseReady({} as Electron.IpcMain)
    ).not.toThrow();
    expect(() => hooks.beforeDatabaseClose()).not.toThrow();
    expect(() => hooks.markAppReady()).not.toThrow();
    expect(() => hooks.markWindowShown()).not.toThrow();
    expect(() =>
      hooks.watchRendererView({} as Electron.WebContents, "console")
    ).not.toThrow();
    await expect(hooks.afterWorkersStopped()).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalled();
  });
});
