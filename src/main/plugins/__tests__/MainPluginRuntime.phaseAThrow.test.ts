// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log";
import { describe, expect, it, vi } from "vitest";

import { MainPluginRuntime } from "../MainPluginRuntime";
import { PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE } from "../pluginLoadError";

import type { MainPluginRuntimeDeps } from "../MainPluginRuntime";
import type * as pluginLoader from "../pluginLoader";

vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: fns, ...fns };
});

vi.mock("electron", () => ({
  MessageChannelMain: class {
    port1 = { on: vi.fn(), off: vi.fn(), close: vi.fn() };
    port2 = { close: vi.fn() };
  },
  app: { getVersion: () => "1.0.0", getPath: () => "/tmp", isPackaged: false },
}));

vi.mock("../pluginDiscovery", () => ({
  discoverPlugins: () => [
    { source: "user", path: "/fake/@test/hostile-throw" },
    { source: "user", path: "/fake/@test/next-plugin" },
  ],
  userRoot: () => "/nonexistent/plugins-root",
}));

vi.mock("../manifestParser", () => ({
  describeManifestError: () => "",
  parseManifest: (p: string) => {
    const id = p.replace("/fake/", "");
    return {
      ok: true,
      manifest: {
        id,
        main: "dist/main.js",
        version: "0.1.0",
        access: [],
        trust: "unsigned",
        enginesLore: "^1.0.0",
      },
    };
  },
}));

vi.mock("../pluginRegistryRepo", () => ({
  upsertPlugin: vi.fn(),
  markErrored: vi.fn(),
  markMissing: vi.fn(),
  getAll: () => [],
  getById: () => null,
  setUserDisabled: vi.fn(),
  deletePlugin: vi.fn(),
}));

vi.mock("../pluginLoader", async (importActual) => {
  const actual = await importActual<typeof pluginLoader>();
  return {
    ...actual,
    loadAndRegisterPlugin: vi.fn((args: { manifest: { id: string } }) => {
      if (args.manifest.id === "@test/hostile-throw") {
        throw {
          message: "boom",
          get stack(): string {
            throw new Error("stack getter");
          },
        };
      }
      return {
        ok: true,
        plugin: {
          manifest: args.manifest,
          deactivate: vi.fn(),
          bridge: { dispose: vi.fn() },
        },
      };
    }),
  };
});

describe("MainPluginRuntime — Phase A throws a hostile value", () => {
  it("records the failure and lets the next plugin load", async () => {
    const ipc = {
      handle: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      removeHandler: vi.fn(),
      removeAllListeners: vi.fn(),
    };
    const runtime = new MainPluginRuntime({
      ipcMain: ipc as unknown as Electron.IpcMain,
      getWebContents: () => [],
      getCurrentRepository: () => null,
    } as MainPluginRuntimeDeps);
    await runtime.start();

    const errored = (
      runtime as unknown as { erroredPlugins: Record<string, string> }
    ).erroredPlugins;
    expect(errored["@test/hostile-throw"]).toBe(
      PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE
    );
    expect(
      vi.mocked(log.error).mock.calls.some((c) => String(c[0]).includes("boom"))
    ).toBe(true);
    expect(runtime.getPhase("@test/next-plugin")).toBe("loaded");

    await runtime.shutdown();
  });
});
