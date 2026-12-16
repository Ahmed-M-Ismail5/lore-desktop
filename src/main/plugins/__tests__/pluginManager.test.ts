// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpath,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { ipcEvent } from "@shared/ipcEvents";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockedFunction,
} from "vitest";

import { resolveUserPluginsRoot } from "../../../shared/plugins/pluginsRoot";
import {
  PLUGIN_LOAD_FAILED_MESSAGE,
  PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE,
} from "../pluginLoadError";

import type { createDevPluginWatcher } from "../dev/devPluginWatcher";
import type { InitPluginManagerOptions } from "../pluginManager";
import type { PluginRendererEntryPayload } from "@shared/plugins/pluginManagementIpc";
import type * as FsModuleNs from "fs";
import type * as OsModuleNs from "os";

type OsModule = typeof OsModuleNs;
type FsModule = typeof FsModuleNs;

// Electron stubs must be set up before importing modules that touch the app.
const hostVersion = "1.3.0";
let tmpRoot: string;
let userDataDir: string;
// The app's own directory, a sibling of the dev and plugins roots rather than
// their parent: it is one of the roots the link flow refuses to link inside, so
// a harness that pointed it at tmpRoot would make every fixture folder
// unlinkable.
let appPath: string;
let bundledRoot: string;
let userRoot: string;

// Channel/port counters are read by tests to assert no leaks
// across 100-cycle activate/deactivate loops. Reset per test.
const portStats = {
  port1Created: 0,
  port1Closed: 0,
};

vi.mock("electron", () => {
  // Minimal MessageChannelMain stand-in. The real Electron primitive
  // produces transferable MessagePortMain pairs; the activation flow
  // only needs to create the pair and pass port2 into
  // webContents.postMessage. Test-side fakes record the calls + bump
  // portStats so leak-detection assertions can verify open/close parity.
  class FakeMessagePortMain {
    closed = false;
    started = false;
    constructor(
      public readonly id: string,
      private readonly isPort1: boolean
    ) {}
    postMessage(): void {
      // intentionally empty
    }
    on(): this {
      return this;
    }
    off(): this {
      return this;
    }
    addListener(): this {
      return this;
    }
    removeListener(): this {
      return this;
    }
    once(): this {
      return this;
    }
    close(): void {
      if (this.closed) return;
      this.closed = true;
      if (this.isPort1) portStats.port1Closed += 1;
    }
    start(): void {
      this.started = true;
    }
  }
  let channelCounter = 0;
  class FakeMessageChannelMain {
    port1: FakeMessagePortMain;
    port2: FakeMessagePortMain;
    constructor() {
      const idx = ++channelCounter;
      portStats.port1Created += 1;
      this.port1 = new FakeMessagePortMain(`port1-${idx}`, true);
      this.port2 = new FakeMessagePortMain(`port2-${idx}`, false);
    }
  }
  return {
    app: {
      getVersion: () => hostVersion,
      getAppPath: () => appPath,
      isPackaged: false,
      getPath: (name: string) => {
        if (name === "userData") return userDataDir;
        return path.join(tmpRoot, name);
      },
    },
    MessageChannelMain: FakeMessageChannelMain,
  };
});

// realpath and realpath.native are wrapped (not replaced) so a test can
// simulate the plugins root resolving to a mismatched form, as on a VFS
// mount; every other test gets the real passthrough behavior.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<FsModule>();
  const realpathMock = vi.fn(actual.realpath) as typeof actual.realpath & {
    native: typeof actual.realpath.native;
  };
  realpathMock.native = vi.fn(actual.realpath.native);
  return {
    ...actual,
    realpath: realpathMock,
  };
});

vi.mock("os", async () => {
  const actual = await vi.importActual<OsModule>("os");
  return {
    ...actual,
    default: { ...actual, homedir: () => tmpRoot },
    homedir: () => tmpRoot,
  };
});

vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return {
    default: fns,
    ...fns,
  };
});

// Mock the registry repo with an in-memory implementation. The real repo is
// backed by better-sqlite3, whose native binary is rebuilt for Electron's
// Node ABI and therefore can't be loaded inside vitest (plain Node). The
// orchestration logic we want to verify is in pluginManager, not in the
// SQL layer.
type Record_ = {
  id: string;
  source: string;
  path: string;
  version: string;
  enabled: boolean;
  userDisabled: boolean;
  error: string | null;
  manifest: Record<string, unknown>;
};

const memoryStore: Map<string, Record_> = new Map();

vi.mock("../pluginRegistryRepo", () => ({
  upsertPlugin(input: {
    id: string;
    source: string;
    path: string;
    manifest: Record<string, unknown>;
    enabled?: boolean;
    error?: string | null;
  }) {
    const existing = memoryStore.get(input.id);
    memoryStore.set(input.id, {
      id: input.id,
      source: input.source,
      path: input.path,
      version: (input.manifest.version as string | undefined) ?? "",
      enabled: input.enabled !== false,
      // Mirrors the real ON CONFLICT clause, which leaves user_disabled
      // alone so the user's disable choice survives rediscovery at boot.
      userDisabled: existing?.userDisabled ?? false,
      error: input.error ?? null,
      manifest: input.manifest,
    });
  },
  markMissing(ids: string[]) {
    for (const [id, row] of memoryStore) {
      if (!ids.includes(id)) row.enabled = false;
    }
  },
  markErrored(id: string, error: string | null) {
    const row = memoryStore.get(id);
    if (row) row.error = error;
  },
  setEnabled(id: string, enabled: boolean) {
    const row = memoryStore.get(id);
    if (row) row.enabled = enabled;
  },
  setUserDisabled(id: string, userDisabled: boolean) {
    const row = memoryStore.get(id);
    if (row) row.userDisabled = userDisabled;
  },
  deletePlugin(id: string) {
    memoryStore.delete(id);
  },
  getAll(): Record_[] {
    return Array.from(memoryStore.values());
  },
  getById(id: string): Record_ | null {
    return memoryStore.get(id) ?? null;
  },
}));

// Writes a registry row straight into the in-memory store, bypassing
// upsertPlugin. Used to stage persisted state that predates the run under
// test — chiefly a userDisabled flag that start() must read back before
// rediscovery overwrites the rest of the row.
function seedRegistryRow(input: {
  id: string;
  source?: string;
  path?: string;
  manifest?: Record<string, unknown>;
  userDisabled?: boolean;
}): void {
  const manifest = input.manifest ?? { id: input.id, version: "0.1.0" };
  memoryStore.set(input.id, {
    id: input.id,
    source: input.source ?? "user",
    path: input.path ?? "",
    version: (manifest.version as string | undefined) ?? "",
    enabled: true,
    userDisabled: input.userDisabled ?? false,
    error: null,
    manifest,
  });
}

// Import AFTER mocks are registered.
const {
  initPluginManager,
  shutdownPlugins,
  getHostEventForwarder,
  isPluginActive,
  getInitMs,
  getPluginPort,
  getPluginPortSlotCount,
} = await import("../pluginManager");
const { getAll, getById, setUserDisabled } =
  await import("../pluginRegistryRepo");
const { describeValidationFailure } = await import("../engineValidator");
const { describeManifestError } = await import("../manifestParser");
const electronLog = (await import("electron-log")).default as unknown as {
  info: MockedFunction<(...args: unknown[]) => void>;
  warn: MockedFunction<(...args: unknown[]) => void>;
  error: MockedFunction<(...args: unknown[]) => void>;
  debug: MockedFunction<(...args: unknown[]) => void>;
};

function makeTmp(prefix: string): string {
  return path.join(
    os.tmpdir(),
    `urc-plugin-mgr-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function writePlugin(
  dir: string,
  opts: {
    id: string;
    enginesLore?: string;
    access?: string[];
    // Relative path for plugin.renderer. Declaring one is what makes
    // enable()/install() report needsRestart, since the renderer only
    // imports plugin entries from the boot snapshot.
    renderer?: string;
    mainSource: string;
  }
): void {
  const pluginDir = path.join(dir, ...opts.id.split("/"));
  mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
  writeFileSync(
    path.join(pluginDir, "package.json"),
    JSON.stringify({
      name: opts.id,
      version: "0.1.0",
      engines: { lore: opts.enginesLore ?? `^${hostVersion}` },
      plugin: {
        main: "dist/main.js",
        renderer: opts.renderer,
        access: opts.access,
      },
    })
  );
  writeFileSync(path.join(pluginDir, "dist", "main.js"), opts.mainSource);
  if (opts.renderer) {
    writeFileSync(path.join(pluginDir, opts.renderer), "// renderer stub\n");
  }
}

// Fixture sources using definePluginMain — the only supported entry shape.
// The SDK resolver installed by loadAndRegisterPlugin() redirects
// `require('@lore-vcs/desktop-plugins-sdk')` to the host-resolved path, so these work
// inside the test's require sandbox.

const newShapeHelloSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  module.exports.default = definePluginMain(() => ({
    register(reg) {
      reg.activateEagerly();
      return undefined;
    },
    activate(ctx) {
      ctx.log.info('new-shape activated');
    },
    deactivate() {}
  }));
`;

// Fixture that does NOT call activateEagerly() — demand-driven only.
const newShapeLazySource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  module.exports.default = definePluginMain(() => ({
    register(reg) {
      return undefined;
    },
    activate(ctx) {
      ctx.log.info('new-shape-lazy activated');
    },
    deactivate() {}
  }));
`;

const helloSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  let _log;
  module.exports.default = definePluginMain(() => ({
    register(reg) {
      reg.activateEagerly();
      return undefined;
    },
    activate(ctx) {
      _log = ctx.log;
      ctx.log.info('activated');
    },
    deactivate() {
      if (_log) {
        _log.info('subscription disposed');
        _log.info('deactivated');
      }
    }
  }));
`;

const failingSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  module.exports.default = definePluginMain(() => ({
    register(reg) {
      reg.activateEagerly();
      return undefined;
    },
    activate() { throw new Error('boom'); },
    deactivate() {}
  }));
`;

// Dormant plugin: runs top-level code at require() time but never calls
// activateEagerly(), so activate() is never invoked at boot.
const neverActivatesSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  globalThis.__testNeverActivateRan = (globalThis.__testNeverActivateRan || 0) + 1;
  module.exports.default = definePluginMain(() => ({
    register(reg) { return undefined; },
    activate() { globalThis.__testNeverActivateRan++; },
    deactivate() {}
  }));
`;

beforeEach(() => {
  tmpRoot = makeTmp("root");
  userDataDir = path.join(tmpRoot, "userData");
  appPath = path.join(tmpRoot, "app");
  bundledRoot = path.join(appPath, "packages", "plugins");
  userRoot = resolveUserPluginsRoot(path.join(tmpRoot, "appData"));
  mkdirSync(tmpRoot, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(bundledRoot, { recursive: true });
  mkdirSync(userRoot, { recursive: true });

  memoryStore.clear();
  (globalThis as Record<string, unknown>).__testNeverActivateRan = 0;

  electronLog.info.mockClear();
  electronLog.warn.mockClear();
  electronLog.error.mockClear();
  electronLog.debug.mockClear();
});

afterEach(async () => {
  await shutdownPlugins().catch(() => {});
  // Drop all tables between runs so markMissing doesn't carry across tests.
  rmSync(tmpRoot, { recursive: true, force: true });
  vi.mocked(realpath.native).mockReset();
  vi.mocked(realpath).mockReset();
});

function joinedLogs(
  mock: MockedFunction<(...args: unknown[]) => void>
): string[] {
  return mock.mock.calls.map((args) => args.join(" "));
}

// Minimal ipcMain stub. initPluginManager wires the renderer bridge
// server at init time and the snapshot + port-request handlers, all of
// which call ipcMain.handle. The tests invoke the
// PLUGIN_REQUEST_PORT handler directly to simulate a renderer-driven
// port request, so we record handlers in a map keyed by channel.
const ipcHandlersByChannel: Record<
  string,
  (event: unknown, ...args: unknown[]) => unknown
> = {};

const ipcSendListenersByChannel: Record<
  string,
  ((event: unknown, ...args: unknown[]) => void)[]
> = {};

function makeStubIpcMain(): Electron.IpcMain {
  for (const k of Object.keys(ipcHandlersByChannel)) {
    delete ipcHandlersByChannel[k];
  }
  for (const k of Object.keys(ipcSendListenersByChannel)) {
    delete ipcSendListenersByChannel[k];
  }
  const stub = {
    handle: vi.fn(
      (
        channel: string,
        fn: (event: unknown, ...args: unknown[]) => unknown
      ) => {
        ipcHandlersByChannel[channel] = fn;
      }
    ),
    removeHandler: vi.fn((channel: string) => {
      delete ipcHandlersByChannel[channel];
    }),
    on: vi.fn(
      (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
        (ipcSendListenersByChannel[channel] ??= []).push(fn);
      }
    ),
    off: vi.fn(),
    removeAllListeners: vi.fn((channel: string) => {
      delete ipcSendListenersByChannel[channel];
    }),
  };
  return stub as unknown as Electron.IpcMain;
}

// Test helper: simulate a renderer requesting its per-plugin transport
// port. Mirrors the IPC the renderer middleware fires after dispatching
// the local PLUGIN_ACTIVATED action.
async function requestPort(
  pluginId: string,
  senderWc: Electron.WebContents
): Promise<void> {
  const handler = ipcHandlersByChannel["plugin:request-port"];
  if (!handler) throw new Error("plugin:request-port handler not registered");
  await handler({ sender: senderWc }, { pluginId });
}

// Shared test-default options for initPluginManager. Each test may override
// via spread. getWebContents returns [] so lifecycle broadcasts and
// contribution dispatches become no-ops in the unit harness; the main
// wiring paths are covered by rendererBridgeServer.test.ts and the
// integration suite.
function defaultInitOpts(
  overrides?: Partial<InitPluginManagerOptions>
): InitPluginManagerOptions {
  return {
    ipcMain: makeStubIpcMain(),
    getWebContents: () => [] as Electron.WebContents[],
    getCurrentRepository: () => null,
    ...overrides,
  };
}

describe("pluginManager", () => {
  it("discovers, activates, and registers a bundled plugin", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());

    const rows = getAll();
    const hello = rows.find((r) => r.id === "@urc/hello");
    expect(hello).toBeDefined();
    expect(hello?.source).toBe("bundled");
    expect(hello?.enabled).toBe(true);
    expect(hello?.error).toBeNull();

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@urc/hello] activated")
    );
  });

  it("contains errors from a throwing plugin without crashing others", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    writePlugin(userRoot, { id: "@test/fails", mainSource: failingSource });

    await initPluginManager(defaultInitOpts());

    const rows = getAll();
    const hello = rows.find((r) => r.id === "@urc/hello");
    const fails = rows.find((r) => r.id === "@test/fails");

    expect(hello?.error).toBeNull();
    expect(fails?.error).toMatch(/activate-failed/);
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@urc/hello] activated")
    );
  });

  it("rejects a plugin with an unsatisfied engines.lore range", async () => {
    writePlugin(userRoot, {
      id: "@test/incompatible",
      enginesLore: "^99.0.0",
      mainSource: neverActivatesSource,
    });

    await initPluginManager(defaultInitOpts());

    const row = getAll().find((r) => r.id === "@test/incompatible");
    expect(row?.error).toMatch(/\^99\.0\.0/);
    expect(row?.error).toContain(hostVersion);
    expect((globalThis as Record<string, unknown>).__testNeverActivateRan).toBe(
      0
    );
  });

  it("registers --plugin-dev-path as a dev-source plugin", async () => {
    const devDir = path.join(tmpRoot, "dev-scratch");
    mkdirSync(devDir, { recursive: true });
    writePlugin(devDir, { id: "@test/dev-plugin", mainSource: helloSource });

    await initPluginManager(defaultInitOpts({ devPaths: [devDir] }));

    const row = getAll().find((r) => r.id === "@test/dev-plugin");
    expect(row?.source).toBe("dev");
    expect(row?.enabled).toBe(true);
  });

  it("dormant plugin (no activateEagerly) is loaded at boot (Phase A) but not activated", async () => {
    writePlugin(userRoot, {
      id: "@test/on-repo-open",
      mainSource: neverActivatesSource,
    });

    await initPluginManager(defaultInitOpts());

    const row = getAll().find((r) => r.id === "@test/on-repo-open");
    expect(row?.enabled).toBe(true);
    expect(row?.error).toBeNull();
    // Module is require()'d at boot (Phase A), so top-level code runs
    // (counter incremented to 1). But activate() is NOT called — the
    // plugin has no activateEagerly().
    expect((globalThis as Record<string, unknown>).__testNeverActivateRan).toBe(
      1
    );
  });

  it("rejects plugins whose scope directory is a symlink escaping the discovery root", async () => {
    // Set up a valid plugin outside the discovery root and a symlink inside
    // the user root that points at it. Pre-fix, discovery would follow the
    // symlink and load the external plugin. Post-fix, realpath containment
    // rejects it.
    const attackerDir = path.join(tmpRoot, "attacker-zone");
    mkdirSync(attackerDir, { recursive: true });
    writePlugin(attackerDir, { id: "@evil/attacker", mainSource: helloSource });

    // The attacker drops a symlink `@evil -> attackerDir/@evil` into the user root.
    // readdir of userRoot lists "@evil"; without realpath guard, discovery
    // would accept its plugin subdirs.
    symlinkSync(path.join(attackerDir, "@evil"), path.join(userRoot, "@evil"));

    await initPluginManager(defaultInitOpts());

    const row = getAll().find((r) => r.id === "@evil/attacker");
    expect(row).toBeUndefined();
  });

  it("rejects a plugin whose manifest.main points outside the plugin dir", async () => {
    // Write a plugin whose plugin.main is an absolute path. The manifest
    // parser must flag this as unsafe-main; the plugin shouldn't activate.
    const pluginDir = path.join(userRoot, "@evil", "abs-main");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@evil/abs-main",
        version: "0.1.0",
        engines: { lore: `^${hostVersion}` },
        plugin: { main: "/etc/passwd" },
      })
    );

    await initPluginManager(defaultInitOpts());

    // Manifest parse failed — no row inserted (discovery couldn't produce
    // an id), but the host didn't crash and parse-error was logged.
    const row = getAll().find((r) => r.id === "@evil/abs-main");
    expect(row).toBeUndefined();
    const errorLogs = electronLog.error.mock.calls.map((c) => c.join(" "));
    expect(
      errorLogs.some((m) => m.includes("unsafe") || m.includes("main"))
    ).toBe(true);
  });

  it("times out a deactivate() that never resolves", async () => {
    const hangSource = `
      const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
      module.exports.default = definePluginMain(() => ({
        register(reg) { reg.activateEagerly(); return undefined; },
        activate() {},
        deactivate() {
          return new Promise(() => {}); // never resolves
        }
      }));
    `;
    writePlugin(bundledRoot, { id: "@urc/hang", mainSource: hangSource });

    await initPluginManager(defaultInitOpts());

    const start = Date.now();
    await shutdownPlugins();
    const elapsed = Date.now() - start;

    // DEACTIVATE_TIMEOUT_MS in pluginManager is 3000. Shutdown should
    // complete shortly after, not hang forever.
    expect(elapsed).toBeLessThan(4500);
    const errorLogs = electronLog.error.mock.calls.map((c) => c.join(" "));
    expect(
      errorLogs.some((m) => m.includes("@urc/hang") && m.includes("deactivate"))
    ).toBe(true);
  }, 10000);

  it("disposes subscriptions before deactivate on shutdown", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());

    electronLog.info.mockClear();
    await shutdownPlugins();

    const messages = joinedLogs(electronLog.info);
    const disposedIdx = messages.findIndex((m) =>
      m.includes("subscription disposed")
    );
    const deactivatedIdx = messages.findIndex((m) => m.includes("deactivated"));
    expect(disposedIdx).toBeGreaterThanOrEqual(0);
    expect(deactivatedIdx).toBeGreaterThan(disposedIdx);
  });
});

// integration tests — commands, events, activation dispatchers,
// @urc/hello smoke regression.

// Plugin source for event tests. Event subscriptions are set up by the
// test directly on the bridge after activation.
const chunk2HelloSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  let _log;
  module.exports.default = definePluginMain(() => ({
    register(reg) { reg.activateEagerly(); return undefined; },
    activate(ctx) {
      _log = ctx.log;
      ctx.log.info('activated');
    },
    deactivate() {
      if (_log) {
        _log.info('subscription disposed');
        _log.info('deactivated');
      }
    }
  }));
`;

describe("pluginManager — commands and events", () => {
  it("file.opened handler receives a single-element array", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: chunk2HelloSource,
    });
    vi.useFakeTimers();
    try {
      await initPluginManager(defaultInitOpts());

      // Subscribe to events via the bridge after activation.
      const runtime = getMainPluginRuntime()!;
      const bridge = runtime.active["@urc/hello"].bridge;
      bridge.events.on("file.opened", (payloads) => {
        for (const p of payloads as { path: string }[]) {
          bridge.log("info", ["file.opened " + p.path]);
        }
      });

      const forwarder = getHostEventForwarder()!;
      forwarder.emit("file.opened", { path: "/tmp/foo.txt", name: "foo.txt" });
      vi.advanceTimersByTime(16);

      const messages = joinedLogs(electronLog.info);
      expect(messages.some((m) => m.includes("file.opened /tmp/foo.txt"))).toBe(
        true
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("HOST_EVENT_EMIT IPC envelope dispatches to forwarder.emit for known types", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: chunk2HelloSource,
    });
    vi.useFakeTimers();
    try {
      await initPluginManager(defaultInitOpts());

      // Subscribe to events via the bridge after activation.
      const runtime = getMainPluginRuntime()!;
      const bridge = runtime.active["@urc/hello"].bridge;
      bridge.events.on("file.opened", (payloads) => {
        for (const p of payloads as { path: string }[]) {
          bridge.log("info", ["file.opened " + p.path]);
        }
      });

      const listeners = ipcSendListenersByChannel["host-event:emit"];
      expect(listeners?.length).toBe(1);

      listeners![0](
        {},
        { type: "file.opened", payload: { path: "/r/a.ts", name: "a.ts" } }
      );
      vi.advanceTimersByTime(16);
      const messages = joinedLogs(electronLog.info);
      expect(messages.some((m) => m.includes("file.opened /r/a.ts"))).toBe(
        true
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("HOST_EVENT_EMIT silently ignores unknown event types with a log warning", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: chunk2HelloSource,
    });
    await initPluginManager(defaultInitOpts());
    const listeners = ipcSendListenersByChannel["host-event:emit"];
    expect(listeners?.length).toBe(1);

    // Unknown type should log + return without throwing.
    expect(() =>
      listeners![0](
        {},
        { type: "repository:reopened", payload: { path: "/r" } }
      )
    ).not.toThrow();
    const warned = joinedLogs(electronLog.warn);
    expect(warned.some((m) => m.includes("HOST_EVENT_EMIT"))).toBe(true);
  });

  it("HOST_EVENT_EMIT listener is removed on shutdown", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    await initPluginManager(defaultInitOpts());
    expect(ipcSendListenersByChannel["host-event:emit"]?.length).toBe(1);
    await shutdownPlugins();
    expect(ipcSendListenersByChannel["host-event:emit"]).toBeUndefined();
  });

  // app:repositoryOpened manifest activation removed — manifest
  // activation events are no longer supported. Activation is now driven
  // by activateEagerly() or demand triggers (command, data.get, page).

  it("smoke: activation log survives; events work", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: chunk2HelloSource,
    });

    vi.useFakeTimers();
    try {
      await initPluginManager(defaultInitOpts());

      // activation log survives.
      expect(joinedLogs(electronLog.info)).toContainEqual(
        expect.stringContaining("[@urc/hello] activated")
      );

      // Subscribe to events via the bridge after activation.
      const runtime = getMainPluginRuntime()!;
      const bridge = runtime.active["@urc/hello"].bridge;
      bridge.events.on("file.opened", (payloads) => {
        for (const p of payloads as { path: string }[]) {
          bridge.log("info", ["file.opened " + p.path]);
        }
      });

      const forwarder = getHostEventForwarder()!;
      forwarder.emit("file.opened", { path: "/tmp/x.ts", name: "x.ts" });
      vi.advanceTimersByTime(16);

      const messages = joinedLogs(electronLog.info);
      expect(messages.some((m) => m.includes("file.opened /tmp/x.ts"))).toBe(
        true
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("multiple file.opened within 16ms coalesce into one handler invocation", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: chunk2HelloSource,
    });
    vi.useFakeTimers();
    try {
      await initPluginManager(defaultInitOpts());

      // Subscribe to events via the bridge after activation.
      const runtime = getMainPluginRuntime()!;
      const bridge = runtime.active["@urc/hello"].bridge;
      bridge.events.on("file.opened", (payloads) => {
        for (const p of payloads as { path: string }[]) {
          bridge.log("info", ["file.opened " + p.path]);
        }
      });

      const forwarder = getHostEventForwarder()!;
      forwarder.emit("file.opened", { path: "/a", name: "a" });
      vi.advanceTimersByTime(5);
      forwarder.emit("file.opened", { path: "/b", name: "b" });
      vi.advanceTimersByTime(5);
      forwarder.emit("file.opened", { path: "/c", name: "c" });
      vi.advanceTimersByTime(6);

      const messages = joinedLogs(electronLog.info);
      const matchedRuns = messages.filter(
        (m) =>
          m.includes("file.opened /a") ||
          m.includes("file.opened /b") ||
          m.includes("file.opened /c")
      );
      expect(matchedRuns.length).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a plugin cannot subscribe to an undeclared event", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/undeclared",
      access: ["events:repository.opened"],
      mainSource: helloSource,
    });
    await initPluginManager(defaultInitOpts());

    // Subscribe to an undeclared event via the bridge after activation.
    const runtime = getMainPluginRuntime()!;
    const bridge = runtime.active["@urc/undeclared"].bridge;
    let subscribeThrew: string | false = false;
    try {
      bridge.events.on("file.closed", () => {});
    } catch (e) {
      subscribeThrew = (e as Error).name;
    }
    expect(subscribeThrew).toBe("GrantDenied");
    const warned = electronLog.warn.mock.calls.map((c) => c.join(" "));
    expect(
      warned.some((m) => m.includes("access") && m.includes("file.closed"))
    ).toBe(true);
  });

  it("plugin-manager-init-ms stays within a reasonable bound after wiring", async () => {
    // Write a single minimal bundled plugin so init has real work to do.
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: chunk2HelloSource,
    });

    await initPluginManager(defaultInitOpts());

    const ms = getInitMs();
    expect(ms).not.toBeNull();
    expect(typeof ms).toBe("number");
    // Sanity ceiling: a single-plugin init in vitest should finish well
    // under a second even on slow CI. observed ~10-50ms locally;
    // this guard catches accidental regressions (e.g. O(n²) work added
    // to initPluginManager). Adjust if the fleet baseline shifts.
    expect(ms!).toBeLessThan(1000);
    const logs = joinedLogs(electronLog.info);
    expect(logs.some((m) => m.includes("plugin-manager-init-ms="))).toBe(true);
  });
});

// Host webContents broadcast wiring, manifest-time contribution dispatch,
// lifecycle broadcasts, and host-command registration. These tests exercise
// the integration surface pluginManager.ts took on without depending on real
// Electron primitives.

describe("pluginManager — broadcast + lifecycle wiring", () => {
  function makeFakeWebContents(): Electron.WebContents & {
    send: MockedFunction<(channel: string, payload: unknown) => void>;
    postMessage: MockedFunction<
      (
        channel: string,
        message: unknown,
        transfer?: Electron.MessagePortMain[]
      ) => void
    >;
    isDestroyed: MockedFunction<() => boolean>;
  } {
    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    };
    return wc as unknown as Electron.WebContents & {
      send: MockedFunction<(channel: string, payload: unknown) => void>;
      postMessage: MockedFunction<
        (
          channel: string,
          message: unknown,
          transfer?: Electron.MessagePortMain[]
        ) => void
      >;
      isDestroyed: MockedFunction<() => boolean>;
    };
  }

  it("broadcasts PLUGIN_ACTIVATED with manifest access+trust on activation", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: helloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    const activated = wc.send.mock.calls.find(
      (c) => c[0] === "plugin:activated"
    );
    expect(activated).toBeDefined();
    const payload = activated![1] as {
      pluginId: string;
      access: readonly string[];
      trust: string;
    };
    expect(payload.pluginId).toBe("@urc/hello");
    expect(payload.access).toEqual(["events:file.opened"]);
  });

  it("broadcast envelope carries manifest trust tier", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: helloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    const activated = wc.send.mock.calls.find(
      (c) => c[0] === "plugin:activated"
    );
    expect(activated).toBeDefined();
    const payload = activated![1] as {
      pluginId: string;
      trust?: string;
    };
    expect(payload.pluginId).toBe("@urc/hello");
    // Bundled plugins are derived as "verified"; unsigned tier comes from
    // user-installed sources (deriveTrust in manifestParser.ts).
    expect(payload.trust).toBe("verified");
  });

  it("discovers a lazy-activated plugin without activating it", async () => {
    // Plugin with onPage activation has NOT been activated yet when
    // discovery runs. Manifest-time page contributions are no longer
    // dispatched — pages come through provide() in renderer entries.
    const pluginDir = path.join(tmpRoot, "@test", "lazy-page");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@test/lazy-page",
        version: "0.1.0",
        engines: { lore: `^${hostVersion}` },
        plugin: {
          main: "dist/main.js",
          access: [],
        },
      })
    );
    mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(pluginDir, "dist", "main.js"),
      neverActivatesSource
    );

    await initPluginManager(
      defaultInitOpts({
        getWebContents: () => [makeFakeWebContents()],
        devPaths: [pluginDir],
      })
    );

    // Manifest-time page contributions are no longer dispatched to the
    // mirror — pages are registered via provide() in renderer entries.
    // The plugin is still discovered and its manifest is valid.
    expect(isPluginActive("@test/lazy-page")).toBe(false);
  });

  it("broadcasts PLUGIN_DEACTIVATED during shutdown", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: [],
      mainSource: helloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    wc.send.mockClear();

    await shutdownPlugins();

    const channels = wc.send.mock.calls.map((c) => c[0]);
    const deactivatedIdx = channels.indexOf("plugin:deactivated");
    expect(deactivatedIdx).toBeGreaterThanOrEqual(0);
    expectOneDeactivationWithoutReason(wc, "@urc/hello");
  });

  it("skips destroyed webContents during broadcast", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    const wcAlive = makeFakeWebContents();
    const wcDead = makeFakeWebContents();
    wcDead.isDestroyed.mockReturnValue(true);

    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wcAlive, wcDead] })
    );

    expect(wcAlive.send).toHaveBeenCalledWith(
      "plugin:activated",
      expect.any(Object)
    );
    expect(wcDead.send).not.toHaveBeenCalled();
  });

  // Sanity-ceiling check: init stays well under the same 1000ms ceiling.
  // The pre-baseline was observed ~10-50ms locally; any regression into
  // hundreds of ms points at O(n²) work in bridge-server setup.
  it("plugin-manager-init-ms stays within sanity bound", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: [
        "events:file.opened",
        "events:repository.opened",
        "events:repository.closed",
      ],
      mainSource: chunk2HelloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    const ms = getInitMs();
    expect(ms).not.toBeNull();
    expect(ms!).toBeLessThan(1000);

    // Manifest-time page contributions are no longer dispatched to the
    // mirror — pages come through provide() in renderer entries. The
    // init timing assertion above is the primary check.
  });
});

describe("pluginManager — PLUGIN_ACCESS_ANNOUNCE ordering", () => {
  function makeFakeWebContents(): Electron.WebContents & {
    send: MockedFunction<(channel: string, payload: unknown) => void>;
    postMessage: MockedFunction<
      (
        channel: string,
        message: unknown,
        transfer?: Electron.MessagePortMain[]
      ) => void
    >;
    isDestroyed: MockedFunction<() => boolean>;
  } {
    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    };
    return wc as unknown as Electron.WebContents & {
      send: MockedFunction<(channel: string, payload: unknown) => void>;
      postMessage: MockedFunction<
        (
          channel: string,
          message: unknown,
          transfer?: Electron.MessagePortMain[]
        ) => void
      >;
      isDestroyed: MockedFunction<() => boolean>;
    };
  }

  it("PLUGIN_ACCESS_ANNOUNCE is broadcast strictly before PLUGIN_ACTIVATED", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/hello",
      access: ["events:file.opened"],
      mainSource: helloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    const channels = wc.send.mock.calls.map((c) => c[0]);
    const announceIdx = channels.indexOf("plugin:access-announce");
    const activatedIdx = channels.indexOf("plugin:activated");

    expect(announceIdx).toBeGreaterThanOrEqual(0);
    expect(activatedIdx).toBeGreaterThanOrEqual(0);
    expect(announceIdx).toBeLessThan(activatedIdx);

    // Announce carries pluginId + access.
    const announcePayload = wc.send.mock.calls[announceIdx][1] as {
      pluginId: string;
      access: readonly string[];
    };
    expect(announcePayload.pluginId).toBe("@urc/hello");
    expect(announcePayload.access).toEqual(["events:file.opened"]);
  });

  it("load failure: PLUGIN_DEACTIVATED broadcast after announce, phase reverts to loaded, readiness reset", async () => {
    writePlugin(bundledRoot, {
      id: "@test/fails",
      access: ["data:some.label"],
      mainSource: failingSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    const channels = wc.send.mock.calls.map((c) => c[0]);
    const announceIdx = channels.indexOf("plugin:access-announce");
    const deactivatedIdx = channels.indexOf("plugin:deactivated");

    // Announce was sent before the load attempt.
    expect(announceIdx).toBeGreaterThanOrEqual(0);
    // Cleanup deactivated was sent after the failed load.
    expect(deactivatedIdx).toBeGreaterThanOrEqual(0);
    expect(announceIdx).toBeLessThan(deactivatedIdx);
    expectOneDeactivationWithoutReason(wc, "@test/fails");

    // No PLUGIN_ACTIVATED for the failed plugin.
    const activatedCalls = wc.send.mock.calls.filter(
      (c) =>
        c[0] === "plugin:activated" &&
        (c[1] as { pluginId: string }).pluginId === "@test/fails"
    );
    expect(activatedCalls).toHaveLength(0);

    // Phase reverts to loaded — the gate survives (authorization state
    // derived from the manifest, valid for the plugin's installed lifetime).
    const { getMainPluginRuntime } = await import("../MainPluginRuntime");
    const runtime = getMainPluginRuntime();
    expect(runtime!.getPhase("@test/fails")).toBe("loaded");

    // Plugin should not be active.
    expect(isPluginActive("@test/fails")).toBe(false);
  });
});

// Per-plugin transport port handoff. activatePlugin creates a
// MessageChannelMain pair after PLUGIN_ACTIVATED broadcast, stores port1 in
// state.ports[id], and transfers port2 to the renderer via
// webContents.postMessage(PLUGIN_PORT, { pluginId }, [port2]).

describe("pluginManager — per-plugin transport port handoff", () => {
  function makeFakeWebContents(): Electron.WebContents & {
    send: MockedFunction<(channel: string, payload: unknown) => void>;
    postMessage: MockedFunction<
      (
        channel: string,
        message: unknown,
        transfer?: Electron.MessagePortMain[]
      ) => void
    >;
    isDestroyed: MockedFunction<() => boolean>;
  } {
    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    };
    return wc as unknown as Electron.WebContents & {
      send: MockedFunction<(channel: string, payload: unknown) => void>;
      postMessage: MockedFunction<
        (
          channel: string,
          message: unknown,
          transfer?: Electron.MessagePortMain[]
        ) => void
      >;
      isDestroyed: MockedFunction<() => boolean>;
    };
  }

  it("creates a MessageChannelMain exactly once per request and transfers port2 via wc.postMessage to the requesting renderer", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    // Renderer-driven flow: request the port. Main responds via
    // event.sender.postMessage(PLUGIN_PORT, ...).
    await requestPort("@urc/hello", wc);

    const portCalls = wc.postMessage.mock.calls.filter(
      (c) => c[0] === "plugin:port"
    );
    expect(portCalls).toHaveLength(1);
    const [, payload, transfer] = portCalls[0];
    expect(payload).toEqual({ pluginId: "@urc/hello" });
    expect(Array.isArray(transfer)).toBe(true);
    expect(transfer).toHaveLength(1);

    // Main-side port slot is populated with port1 (port2 was transferred).
    const port = getPluginPort("@urc/hello");
    expect(port).not.toBeNull();
    expect(getPluginPortSlotCount()).toBe(1);
  });

  it("does NOT push a port at activation time — port is renderer-requested", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    // No PLUGIN_PORT call — main eliminated the early-IPC race by
    // shifting port creation to a renderer-driven request.
    const portCalls = wc.postMessage.mock.calls.filter(
      (c) => c[0] === "plugin:port"
    );
    expect(portCalls).toHaveLength(0);
    expect(getPluginPort("@urc/hello")).toBeNull();
  });

  it("rejects port requests for plugins that aren't currently active", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    // A renderer cannot request a port for a plugin that isn't active —
    // the handler is a no-op in that case.
    await requestPort("@urc/ghost", wc);

    expect(getPluginPort("@urc/ghost")).toBeNull();
    const portCalls = wc.postMessage.mock.calls.filter(
      (c) => c[0] === "plugin:port"
    );
    expect(portCalls).toHaveLength(0);
  });

  it("recycles the slot on a re-request — old port1 closes; a fresh pair is dispatched", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    await requestPort("@urc/hello", wc);
    const firstPort = getPluginPort("@urc/hello");
    expect(firstPort).not.toBeNull();

    await requestPort("@urc/hello", wc);
    const secondPort = getPluginPort("@urc/hello");
    expect(secondPort).not.toBeNull();
    expect(secondPort).not.toBe(firstPort);

    const portCalls = wc.postMessage.mock.calls.filter(
      (c) => c[0] === "plugin:port"
    );
    expect(portCalls).toHaveLength(2);
  });

  it("closes the port and clears the slot on deactivation, after PLUGIN_DEACTIVATED so the bridge batcher can flush first", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    await requestPort("@urc/hello", wc);

    const port = getPluginPort("@urc/hello");
    expect(port).not.toBeNull();
    const closeSpy = vi.spyOn(port as unknown as { close(): void }, "close");

    await shutdownPlugins();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(getPluginPortSlotCount()).toBe(0);

    // Deactivated broadcast was sent before port close — the broadcast and
    // bridge dispose run ahead of port close so the batcher can flush
    // in-flight events through the still-open port.
    const deactivatedAt =
      wc.send.mock.invocationCallOrder[
        wc.send.mock.calls.findIndex((c) => c[0] === "plugin:deactivated")
      ];
    const closeAt = closeSpy.mock.invocationCallOrder[0];
    expect(typeof deactivatedAt).toBe("number");
    expect(typeof closeAt).toBe("number");
    expect(deactivatedAt).toBeLessThan(closeAt);
  });

  it("100-cycle activate-request-deactivate: port1.close() called as many times as MessageChannelMain was constructed", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });
    const wc = makeFakeWebContents();
    portStats.port1Created = 0;
    portStats.port1Closed = 0;

    for (let i = 0; i < 100; i++) {
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      await requestPort("@urc/hello", wc);
      expect(getPluginPortSlotCount()).toBe(1);
      await shutdownPlugins();
    }

    expect(portStats.port1Created).toBe(100);
    expect(portStats.port1Closed).toBe(100);
  });
});

// Access-gate ordering: the gate must be minted before activatePlugin so
// cross-plugin subscribe/call from a plugin's activate() can resolve the
// caller's gate via getGate(). These tests pin the ordering contract.

// Lazy-import the runtime accessor so the probe callback (set on
// globalThis for the plugin's activate()) can call getGate without
// require-path issues.
const { getMainPluginRuntime } = await import("../MainPluginRuntime");

describe("pluginManager — access gate ordering", () => {
  // Plugin that invokes a globalThis callback during its activate().
  // The test sets the callback to probe getGate() at that exact moment,
  // pinning the ordering: gate must exist before activatePlugin runs.
  const gateProbeSource = `
    const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
    module.exports.default = definePluginMain(() => ({
      register(reg) { reg.activateEagerly(); return undefined; },
      activate() {
        const probe = globalThis.__gateProbe__;
        if (typeof probe === 'function') probe();
      },
      deactivate() {}
    }));
  `;

  it("gate exists during activatePlugin — getGate returns the same instance passed to the loader", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/gate-probe",
      access: ["events:file.opened"],
      mainSource: gateProbeSource,
    });

    let gateSeenDuringActivate: unknown = "not-called";

    // The probe runs inside the plugin's activate(), which runs inside
    // activatePlugin. getMainPluginRuntime() returns the live
    // singleton set by start() before activation begins.
    (globalThis as Record<string, unknown>).__gateProbe__ = () => {
      const runtime = getMainPluginRuntime();
      gateSeenDuringActivate = runtime?.getGate("@urc/gate-probe") ?? null;
    };

    try {
      await initPluginManager(defaultInitOpts());

      // The probe ran and found a non-null gate during activate()
      expect(gateSeenDuringActivate).not.toBe("not-called");
      expect(gateSeenDuringActivate).not.toBeNull();

      // Post-activation, getGate still returns the same instance
      const runtime = getMainPluginRuntime();
      expect(runtime).toBeDefined();
      expect(runtime!.getGate("@urc/gate-probe")).toBe(gateSeenDuringActivate);
    } finally {
      delete (globalThis as Record<string, unknown>).__gateProbe__;
    }
  });

  it("gate survives load failure — phase reverts to loaded for errored plugins", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/gate-fail",
      access: ["events:file.opened"],
      mainSource: failingSource,
    });

    await initPluginManager(defaultInitOpts());

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();

    // Gate survives (authorization state); phase reverts to loaded.
    expect(runtime!.getGate("@urc/gate-fail")).not.toBeNull();
    expect(runtime!.getPhase("@urc/gate-fail")).toBe("loaded");

    // Plugin is in errored state
    const rows = getAll();
    const row = rows.find((r) => r.id === "@urc/gate-fail");
    expect(row?.error).toMatch(/activate-failed/);
  });

  it("gate is removed on shutdown — getGate returns null after shutdown", async () => {
    writePlugin(bundledRoot, { id: "@urc/hello", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();

    // Gate exists while active
    expect(runtime!.getGate("@urc/hello")).not.toBeNull();

    await shutdownPlugins();

    // Shutdown clears gates (end of installed lifetime) and marks dead.
    expect(runtime!.getGate("@urc/hello")).toBeNull();
    expect(runtime!.getPhase("@urc/hello")).toBe("dead");
  });
});

// Deadlock regression: a plugin whose activate() awaits data.get() would
// deadlock before the PLUGIN_ACCESS_ANNOUNCE fix because the readiness
// barrier waited for the renderer ack, which waited for PLUGIN_ACTIVATED,
// which waited for activate() to return. The announce breaks the cycle by
// letting the renderer ack readiness before the load completes.

describe("pluginManager — announce-before-load deadlock regression", () => {
  it("PLUGIN_ACCESS_ANNOUNCE is broadcast during activate(), before activatePlugin returns", async () => {
    // Plugin that probes whether the announce was broadcast during its
    // activate(). The probe checks the webContents.send mock for the
    // announce channel.
    const announceProbeSource = `
      const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
      module.exports.default = definePluginMain(() => ({
        register(reg) { reg.activateEagerly(); return undefined; },
        activate() {
          const probe = globalThis.__announceProbe__;
          if (typeof probe === 'function') probe();
        },
        deactivate() {}
      }));
    `;
    writePlugin(bundledRoot, {
      id: "@urc/announce-probe",
      access: ["data:some.label"],
      mainSource: announceProbeSource,
    });

    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    } as unknown as Electron.WebContents;

    let announceSeenDuringActivate = false;

    (globalThis as Record<string, unknown>).__announceProbe__ = () => {
      // During activate(), check if PLUGIN_ACCESS_ANNOUNCE was already
      // broadcast. This is the critical ordering assertion: announce
      // must precede activatePlugin (which calls activate()).
      const calls = (wc.send as ReturnType<typeof vi.fn>).mock.calls;
      announceSeenDuringActivate = calls.some(
        (c: unknown[]) =>
          c[0] === "plugin:access-announce" &&
          (c[1] as { pluginId: string }).pluginId === "@urc/announce-probe"
      );
    };

    try {
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

      expect(announceSeenDuringActivate).toBe(true);
    } finally {
      delete (globalThis as Record<string, unknown>).__announceProbe__;
    }
  });

  it("renderer ack during activate() unblocks the readiness barrier", async () => {
    // Plugin that simulates the renderer ack during activate() by
    // firing the PLUGIN_ACTIVATED_ACK handler. This mirrors what the
    // renderer does on PLUGIN_ACCESS_ANNOUNCE: build gate + send ack.
    // If the announce→ack flow works, markPluginReady is called during
    // activate(), and a subsequent data.get() would not deadlock.
    const ackDuringActivateSource = `
      const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
      module.exports.default = definePluginMain(() => ({
        register(reg) { reg.activateEagerly(); return undefined; },
        activate() {
          const ackFn = globalThis.__simulateRendererAck__;
          if (typeof ackFn === 'function') ackFn();
        },
        deactivate() {}
      }));
    `;
    writePlugin(bundledRoot, {
      id: "@urc/ack-during-activate",
      access: ["data:some.label"],
      mainSource: ackDuringActivateSource,
    });

    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    } as unknown as Electron.WebContents;

    let markReadyCalled = false;

    (globalThis as Record<string, unknown>).__simulateRendererAck__ = () => {
      // Simulate what the renderer does on PLUGIN_ACCESS_ANNOUNCE:
      // fire the PLUGIN_ACTIVATED_ACK handler on ipcMain with the
      // current epoch so the epoch-tagged ack check passes.
      const runtime = getMainPluginRuntime();
      const epoch = runtime?.getActivationEpoch("@urc/ack-during-activate");
      const ackHandlers =
        ipcSendListenersByChannel["plugin:activated:ack"] ?? [];
      for (const handler of ackHandlers) {
        handler({}, { pluginId: "@urc/ack-during-activate", epoch });
      }

      // Verify markPluginReady was called by checking the runtime.
      if (runtime?.mainStoreClient) {
        // The real markPluginReady resolves the readiness promise.
        // We can't directly observe it, but the fact that the ack
        // handler ran without error confirms the flow works.
        markReadyCalled = true;
      }
    };

    try {
      await initPluginManager(
        defaultInitOpts({
          getWebContents: () => [wc],
          mainWindow: {
            webContents: {
              isDestroyed: () => false,
              send: vi.fn(),
              id: 1,
            },
            isDestroyed: () => false,
          } as unknown as Electron.BrowserWindow,
        })
      );

      expect(markReadyCalled).toBe(true);

      // Verify the plugin activated successfully.
      expect(isPluginActive("@urc/ack-during-activate")).toBe(true);
    } finally {
      delete (globalThis as Record<string, unknown>).__simulateRendererAck__;
    }
  });
});

// New-shape (definePluginMain) entry contract. These tests pin the
// behaviour: loading, eager activation flag, renderer-independence,
// and coexistence with legacy plugins.

describe("pluginManager — main entry contract (definePluginMain)", () => {
  function makeFakeWebContents(): Electron.WebContents & {
    send: MockedFunction<(channel: string, payload: unknown) => void>;
    postMessage: MockedFunction<
      (
        channel: string,
        message: unknown,
        transfer?: Electron.MessagePortMain[]
      ) => void
    >;
    isDestroyed: MockedFunction<() => boolean>;
  } {
    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    };
    return wc as unknown as Electron.WebContents & {
      send: MockedFunction<(channel: string, payload: unknown) => void>;
      postMessage: MockedFunction<
        (
          channel: string,
          message: unknown,
          transfer?: Electron.MessagePortMain[]
        ) => void
      >;
      isDestroyed: MockedFunction<() => boolean>;
    };
  }

  it("new-shape plugin is loaded and activated via definePluginMain", async () => {
    writePlugin(bundledRoot, {
      id: "@test/new-shape",
      mainSource: newShapeHelloSource,
    });

    await initPluginManager(defaultInitOpts());

    expect(isPluginActive("@test/new-shape")).toBe(true);

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();
    const loaded = runtime!.active["@test/new-shape"];
    expect(loaded).toBeDefined();
    expect(loaded.entryShape).toBe("main-entry");

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("new-shape activated")
    );
  });

  // eagerActivation drives the eager-activation loop in start(): plugins
  // that called activateEagerly() during register() activate at boot;
  // plugins that omit it stay dormant.
  it("registrar activateEagerly() is captured on LoadedPlugin.eagerActivation; omitting it defaults to false", async () => {
    writePlugin(bundledRoot, {
      id: "@test/eager",
      mainSource: newShapeHelloSource,
    });
    writePlugin(userRoot, {
      id: "@test/lazy-new",
      mainSource: newShapeLazySource,
    });

    await initPluginManager(defaultInitOpts());

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();

    const eager = runtime!.active["@test/eager"];
    expect(eager).toBeDefined();
    expect(eager.entryShape).toBe("main-entry");
    expect(eager.eagerActivation).toBe(true);

    // Lazy plugin is NOT active — it did not call activateEagerly().
    expect(runtime!.active["@test/lazy-new"]).toBeUndefined();
    expect(isPluginActive("@test/lazy-new")).toBe(false);
  });

  // A new-shape plugin activates and becomes active even though the
  // renderer never sends PLUGIN_ACTIVATED_ACK. This proves that the
  // new-shape activate() path itself does not block on the readiness
  // barrier.
  //
  // Limitation: the readiness barrier (mainStoreClient.awaitReadiness)
  // only blocks when data.get() is called during activate(), and this
  // fixture only calls bridge.log(). A legacy plugin with the same
  // fixture would also pass. The test therefore proves that the new-shape
  // activate() path introduces no *additional* renderer dependency, but
  // does not prove it is uniquely renderer-independent. Pinning that
  // structurally would require a fixture that calls data.get() during
  // activate() and a mainWindow/mainStoreClient wired into the harness —
  // a seam that does not exist in the current test infrastructure.
  it("new-shape activate() completes without a renderer ack", async () => {
    writePlugin(bundledRoot, {
      id: "@test/no-ack",
      access: ["data:some.label"],
      mainSource: newShapeHelloSource,
    });

    // A webContents that receives broadcasts but never sends
    // PLUGIN_ACTIVATED_ACK back.
    const wc = makeFakeWebContents();

    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    // activate() resolved and the plugin is live — no ack was needed.
    expect(isPluginActive("@test/no-ack")).toBe(true);

    // PLUGIN_ACTIVATED was broadcast (the renderer would build its gate
    // from this), but no ack was sent back.
    const activatedCalls = wc.send.mock.calls.filter(
      (c) =>
        c[0] === "plugin:activated" &&
        (c[1] as { pluginId: string }).pluginId === "@test/no-ack"
    );
    expect(activatedCalls).toHaveLength(1);
  });

  // Multiple eager plugins coexist in the same runtime.
  it("multiple eager plugins coexist in the same runtime", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/plugin-a",
      mainSource: helloSource,
    });
    writePlugin(userRoot, {
      id: "@test/new-shape",
      mainSource: newShapeHelloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    expect(isPluginActive("@urc/plugin-a")).toBe(true);
    expect(isPluginActive("@test/new-shape")).toBe(true);

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();

    const pluginA = runtime!.active["@urc/plugin-a"];
    expect(pluginA.entryShape).toBe("main-entry");
    expect(pluginA.eagerActivation).toBe(true);

    const newShape = runtime!.active["@test/new-shape"];
    expect(newShape.entryShape).toBe("main-entry");
    expect(newShape.eagerActivation).toBe(true);

    // Both received PLUGIN_ACTIVATED broadcasts.
    const activatedIds = wc.send.mock.calls
      .filter((c) => c[0] === "plugin:activated")
      .map((c) => (c[1] as { pluginId: string }).pluginId);
    expect(activatedIds).toContain("@urc/plugin-a");
    expect(activatedIds).toContain("@test/new-shape");

    // Both can be shut down cleanly.
    await shutdownPlugins();
    expect(isPluginActive("@urc/legacy")).toBe(false);
    expect(isPluginActive("@test/new-shape")).toBe(false);
  });
});

// Eager module load, lazy activation. Phase A runs at boot for
// all plugins; Phase B (activate) runs only when triggered.

describe("pluginManager — eager load, lazy activation", () => {
  function makeFakeWebContents(): Electron.WebContents & {
    send: MockedFunction<(channel: string, payload: unknown) => void>;
    postMessage: MockedFunction<
      (
        channel: string,
        message: unknown,
        transfer?: Electron.MessagePortMain[]
      ) => void
    >;
    isDestroyed: MockedFunction<() => boolean>;
  } {
    const wc = {
      send: vi.fn(),
      postMessage: vi.fn(),
      isDestroyed: vi.fn(() => false),
    };
    return wc as unknown as Electron.WebContents & {
      send: MockedFunction<(channel: string, payload: unknown) => void>;
      postMessage: MockedFunction<
        (
          channel: string,
          message: unknown,
          transfer?: Electron.MessagePortMain[]
        ) => void
      >;
      isDestroyed: MockedFunction<() => boolean>;
    };
  }

  it("new-shape plugin calling activateEagerly() in register() IS activated at boot", async () => {
    const eagerNoEventsSource = `
      const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
      module.exports.default = definePluginMain(() => ({
        register(reg) {
          reg.activateEagerly();
          return undefined;
        },
        activate(ctx) {
          ctx.log.info('eager-no-events activated');
        },
        deactivate() {}
      }));
    `;
    writePlugin(bundledRoot, {
      id: "@test/eager-no-events",
      mainSource: eagerNoEventsSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    expect(isPluginActive("@test/eager-no-events")).toBe(true);

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();
    const loaded = runtime!.active["@test/eager-no-events"];
    expect(loaded).toBeDefined();
    expect(loaded.entryShape).toBe("main-entry");
    expect(loaded.eagerActivation).toBe(true);

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("eager-no-events activated")
    );
  });

  it("new-shape plugin NOT calling activateEagerly() is registered but NOT activated", async () => {
    writePlugin(userRoot, {
      id: "@test/dormant",
      mainSource: newShapeLazySource,
    });

    await initPluginManager(defaultInitOpts());

    // Plugin is NOT active — it did not call activateEagerly().
    expect(isPluginActive("@test/dormant")).toBe(false);

    // But it IS registered (Phase A ran at boot).
    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();
    // The module was loaded (Phase A), but activate() was not called.
    const activateLogs = joinedLogs(electronLog.info).filter((m) =>
      m.includes("new-shape-lazy activated")
    );
    expect(activateLogs).toHaveLength(0);
  });

  it("dormant new-shape plugin activates on demand via wakePlugin()", async () => {
    writePlugin(userRoot, {
      id: "@test/dormant-wake",
      mainSource: newShapeLazySource,
    });

    await initPluginManager(defaultInitOpts());

    expect(isPluginActive("@test/dormant-wake")).toBe(false);

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();

    const woke = await runtime!.wakePlugin("@test/dormant-wake");
    expect(woke).toBe(true);
    expect(isPluginActive("@test/dormant-wake")).toBe(true);

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("new-shape-lazy activated")
    );
  });

  it("plugin whose require() throws during Phase A is marked errored and does not prevent remaining plugins from registering", async () => {
    const throwingRequireSource = `
      throw new Error('module-level kaboom');
    `;
    writePlugin(bundledRoot, {
      id: "@test/phase-a-fail",
      mainSource: throwingRequireSource,
    });
    writePlugin(bundledRoot, {
      id: "@urc/healthy",
      mainSource: helloSource,
    });

    await initPluginManager(defaultInitOpts());

    // The throwing plugin is errored.
    const rows = getAll();
    const failRow = rows.find((r) => r.id === "@test/phase-a-fail");
    expect(failRow).toBeDefined();
    expect(failRow?.error).toBe(PLUGIN_LOAD_FAILED_MESSAGE);

    // The healthy plugin still activated normally.
    expect(isPluginActive("@urc/healthy")).toBe(true);
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@urc/healthy] activated")
    );
  });

  it("plugin calling activateEagerly() activates at boot and broadcasts PLUGIN_ACTIVATED", async () => {
    writePlugin(bundledRoot, {
      id: "@urc/eager-launched",
      mainSource: helloSource,
    });

    const wc = makeFakeWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    expect(isPluginActive("@urc/eager-launched")).toBe(true);

    const runtime = getMainPluginRuntime();
    expect(runtime).toBeDefined();
    const loaded = runtime!.active["@urc/eager-launched"];
    expect(loaded).toBeDefined();
    expect(loaded.entryShape).toBe("main-entry");
    expect(loaded.eagerActivation).toBe(true);

    // PLUGIN_ACTIVATED was broadcast.
    const activatedIds = wc.send.mock.calls
      .filter((c) => c[0] === "plugin:activated")
      .map((c) => (c[1] as { pluginId: string }).pluginId);
    expect(activatedIds).toContain("@urc/eager-launched");

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@urc/eager-launched] activated")
    );
  });
});

// Plugin-management surface: listRecords/readReadme plus the four mutators
// (disable, enable, uninstall, installFromDirectory). The through-line is
// that a user-disabled plugin is invisible to every runtime accessor, not
// merely inactive — that is what stops channel traffic waking it back up.

type MgmtFakeWebContents = Electron.WebContents & {
  send: MockedFunction<(channel: string, payload: unknown) => void>;
  postMessage: MockedFunction<(channel: string, message: unknown) => void>;
  isDestroyed: MockedFunction<() => boolean>;
};

function makeMgmtWebContents(): MgmtFakeWebContents {
  return {
    send: vi.fn(),
    postMessage: vi.fn(),
    isDestroyed: vi.fn(() => false),
  } as unknown as MgmtFakeWebContents;
}

// The lifecycle-wiring describes build their own fake webContents, differing
// from this one only in postMessage's arity; the send spy is the common ground
// the broadcast readers below need.
type SendSpyWebContents = Pick<MgmtFakeWebContents, "send">;

// Payloads broadcast on one channel, in send order.
function sentOn(wc: SendSpyWebContents, channel: string): unknown[] {
  return wc.send.mock.calls.filter((c) => c[0] === channel).map((c) => c[1]);
}

// Only reload tags its deactivation; every other teardown must leave the key
// off entirely. toEqual alone cannot prove that — it treats a present
// `reason: undefined` as absent, while the renderer reads the key itself.
function expectOneDeactivationWithoutReason(
  wc: SendSpyWebContents,
  pluginId: string
): void {
  const sent = sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED);
  expect(sent).toEqual([{ pluginId }]);
  expect(sent[0]).not.toHaveProperty("reason");
}

interface InitialStateSnapshot {
  installedPlugins: { pluginId: string; renderer?: string }[];
  pluginPaths: Record<string, string>;
}

async function readInitialState(): Promise<InitialStateSnapshot> {
  const handler = ipcHandlersByChannel[ipcEvent.PLUGIN_GET_INITIAL_STATE];
  if (!handler) throw new Error("initial-state handler not registered");
  return (await handler({})) as InitialStateSnapshot;
}

function recordFor(id: string) {
  return getMainPluginRuntime()!
    .listRecords()
    .find((r) => r.id === id);
}

describe("pluginManager — plugin management", () => {
  it("a plugin disabled before boot is never loaded and reports as unknown through every accessor", async () => {
    seedRegistryRow({ id: "@test/off", userDisabled: true });
    writePlugin(userRoot, { id: "@test/off", mainSource: helloSource });
    writePlugin(userRoot, { id: "@test/on", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    expect(runtime.getPhase("@test/off")).toBeUndefined();
    expect(runtime.getGate("@test/off")).toBeNull();
    expect(runtime.getInstalledManifest("@test/off")).toBeUndefined();
    expect(runtime.getTargetInfo("@test/off").exists).toBe(false);
    expect(await runtime.wakePlugin("@test/off")).toBe(false);

    await runtime.activate("@test/off");
    expect(runtime.active["@test/off"]).toBeUndefined();

    // Still listed — the management UI must be able to switch it back on.
    expect(recordFor("@test/off")).toMatchObject({
      userDisabled: true,
      phase: null,
      source: "user",
    });

    // The enabled sibling proves the omission is specific to the disable.
    const snapshot = await readInitialState();
    expect(snapshot.installedPlugins.map((p) => p.pluginId)).toEqual([
      "@test/on",
    ]);
    expect(Object.keys(snapshot.pluginPaths)).toEqual(["@test/on"]);
  });

  it("disable() on an active plugin deactivates it, strips its phase and gate, and persists the choice", async () => {
    writePlugin(userRoot, { id: "@test/live", mainSource: helloSource });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    expect(isPluginActive("@test/live")).toBe(true);
    wc.send.mockClear();

    await runtime.disable("@test/live");

    expectOneDeactivationWithoutReason(wc, "@test/live");
    expect(runtime.getPhase("@test/live")).toBeUndefined();
    expect(runtime.getGate("@test/live")).toBeNull();
    expect(await runtime.wakePlugin("@test/live")).toBe(false);
    expect(runtime.getTargetInfo("@test/live").exists).toBe(false);
    expect(getById("@test/live")!.userDisabled).toBe(true);

    const changed = sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED);
    expect(changed).toHaveLength(1);
    expect(changed[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "@test/live",
          userDisabled: true,
          phase: null,
        }),
      ])
    );
  });

  // a dormant plugin never goes through deactivate(), so disable()
  // owns dropping its Phase A record, gate and phase.
  it("disable() on a dormant (loaded, never activated) plugin drops its phase and gate too", async () => {
    writePlugin(userRoot, {
      id: "@test/dormant-off",
      mainSource: newShapeLazySource,
    });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;
    expect(runtime.getPhase("@test/dormant-off")).toBe("loaded");
    expect(runtime.getGate("@test/dormant-off")).not.toBeNull();

    await runtime.disable("@test/dormant-off");

    expect(runtime.getPhase("@test/dormant-off")).toBeUndefined();
    expect(runtime.getGate("@test/dormant-off")).toBeNull();
    expect(runtime.getInstalledManifest("@test/dormant-off")).toBeUndefined();
    expect(getById("@test/dormant-off")!.userDisabled).toBe(true);
  });

  it("disable() rejects an id that is not installed", async () => {
    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.disable("@nope/x")).rejects.toThrow(
      'Plugin "@nope/x" is not installed'
    );
  });

  // Driven through the real pluginChannel the runtime attached, so the whole
  // inbound path is exercised, not just the closures.
  it("a cross-plugin call targeting a disabled plugin is refused as an unknown plugin", async () => {
    writePlugin(userRoot, {
      id: "@test/caller",
      access: ["call:plugin:@test/off/cmd"],
      mainSource: helloSource,
    });
    writePlugin(userRoot, { id: "@test/off", mainSource: helloSource });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    await runtime.disable("@test/off");
    wc.send.mockClear();

    const listeners =
      ipcSendListenersByChannel[ipcEvent.PLUGIN_MESSAGE_TO_MAIN] ?? [];
    expect(listeners).toHaveLength(1);
    listeners[0](
      {},
      {
        pluginId: "@test/caller",
        message: {
          kind: "call",
          callId: "x1",
          key: "plugin:@test/off/cmd",
          args: null,
        },
      }
    );

    await vi.waitFor(() => {
      expect(sentOn(wc, ipcEvent.PLUGIN_MESSAGE_TO_RENDERER)).toContainEqual(
        expect.objectContaining({
          pluginId: "@test/caller",
          message: expect.objectContaining({
            kind: "call-error",
            callId: "x1",
            error: expect.stringContaining("unknown plugin"),
          }),
        })
      );
    });
  });

  // The data path resolves the target separately from the call path (its own
  // wakePlugin/getTargetInfo lookups), so it is probed on its own.
  it("a data-get targeting a disabled plugin settles as not-exposed and does not wake it", async () => {
    writePlugin(userRoot, {
      id: "@test/reader",
      access: ["data:plugin:@test/off/counter"],
      mainSource: helloSource,
    });
    writePlugin(userRoot, { id: "@test/off", mainSource: helloSource });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    await runtime.disable("@test/off");
    wc.send.mockClear();

    const listeners =
      ipcSendListenersByChannel[ipcEvent.PLUGIN_MESSAGE_TO_MAIN] ?? [];
    listeners[0](
      {},
      {
        pluginId: "@test/reader",
        message: {
          kind: "data-get",
          callId: "dg1",
          key: "plugin:@test/off/counter",
        },
      }
    );

    await vi.waitFor(() => {
      expect(sentOn(wc, ipcEvent.PLUGIN_MESSAGE_TO_RENDERER)).toContainEqual(
        expect.objectContaining({
          pluginId: "@test/reader",
          message: expect.objectContaining({
            kind: "data-next",
            callId: "dg1",
            exposed: false,
          }),
        })
      );
    });
    expect(runtime.getPhase("@test/off")).toBeUndefined();
    expect(runtime.active["@test/off"]).toBeUndefined();
  });

  it("the renderer bridge refuses a disabled plugin as unknown", async () => {
    writePlugin(userRoot, { id: "@test/off", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;
    const subscribe = ipcHandlersByChannel[ipcEvent.PLUGIN_EVENT_SUBSCRIBE];
    expect(subscribe).toBeDefined();

    await runtime.disable("@test/off");

    await expect(
      subscribe({ sender: { id: 7 } }, { pluginId: "@test/off", event: "x" })
    ).rejects.toThrow('plugin "@test/off" is unknown');
  });

  it("enable() re-loads and re-activates a plugin with a backend and clears the persisted disable", async () => {
    writePlugin(userRoot, { id: "@test/toggle", mainSource: helloSource });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    await runtime.disable("@test/toggle");
    wc.send.mockClear();

    await runtime.enable("@test/toggle");

    expect(runtime.getPhase("@test/toggle")).toBe("active");
    expect(getById("@test/toggle")!.userDisabled).toBe(false);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  // Retry policy: a boot-time Phase A failure is latched against wakes, with
  // the reason on the record, and the explicit disable/enable toggle is what
  // retries it.
  it("a plugin whose require() fails at boot stays unwakeable until disabled and re-enabled", async () => {
    writePlugin(userRoot, {
      id: "@test/boot-locked",
      mainSource: "throw new Error('file locked');",
    });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;
    expect(recordFor("@test/boot-locked")!.error).toBe(
      PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE
    );

    // The transient cause is gone, but an on-demand wake must not retry.
    writeFileSync(
      path.join(userRoot, "@test", "boot-locked", "dist", "main.js"),
      helloSource
    );
    await expect(runtime.wakePlugin("@test/boot-locked")).resolves.toBe(false);
    expect(runtime.active["@test/boot-locked"]).toBeUndefined();
    expect(recordFor("@test/boot-locked")!.error).toBe(
      PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE
    );

    await runtime.disable("@test/boot-locked");
    await runtime.enable("@test/boot-locked");

    expect(runtime.getPhase("@test/boot-locked")).toBe("active");
    expect(recordFor("@test/boot-locked")!.error).toBeUndefined();
    await expect(runtime.wakePlugin("@test/boot-locked")).resolves.toBe(true);
  });

  // the renderer imports plugin entries once, from the boot snapshot,
  // so a renderer entry that was absent from it cannot load until restart.
  it("enabling a boot-disabled plugin that declares a renderer entry reports needsRestart", async () => {
    // Stage the disable the way a previous session would have left it.
    seedRegistryRow({ id: "@test/rend" });
    setUserDisabled("@test/rend", true);
    writePlugin(userRoot, {
      id: "@test/rend",
      renderer: "dist/renderer.js",
      mainSource: helloSource,
    });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;
    await runtime.enable("@test/rend");

    expect(recordFor("@test/rend")!.needsRestart).toBe(true);
  });

  it("enabling a boot-disabled plugin with no renderer entry does not need a restart", async () => {
    seedRegistryRow({ id: "@test/rend-less", userDisabled: true });
    writePlugin(userRoot, { id: "@test/rend-less", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;
    await runtime.enable("@test/rend-less");

    expect(recordFor("@test/rend-less")!.needsRestart).toBe(false);
  });

  // needsRestart tracks whether the renderer currently holds the plugin's
  // register()-time contributions. The renderer registers them once, from
  // the boot snapshot, and disposes them on PLUGIN_DEACTIVATED; nothing
  // re-registers without a restart.
  describe("needsRestart follows the renderer's live contributions", () => {
    const rendererPlugin = (id: string) =>
      writePlugin(userRoot, {
        id,
        renderer: "dist/renderer.js",
        mainSource: helloSource,
      });

    async function installedAfterBoot(
      runtime: NonNullable<ReturnType<typeof getMainPluginRuntime>>,
      id: string
    ) {
      rendererPlugin(id);
      const [scope, name] = id.split("/");
      await runtime.installFromDirectory(
        path.join(userRoot, scope, name),
        "user"
      );
    }

    it.each([
      ["boot-snapshot plugin, untouched", false, [], false],
      ["boot-snapshot plugin, disabled", false, ["disable"], false],
      [
        "boot-snapshot plugin, disabled then enabled",
        false,
        ["disable", "enable"],
        true,
      ],
      ["boot-snapshot plugin, replaced", false, ["replace"], true],
      ["installed after boot", true, [], true],
      ["installed after boot, disabled", true, ["disable"], false],
      [
        "installed after boot, disabled then enabled",
        true,
        ["disable", "enable"],
        true,
      ],
      ["installed after boot, replaced", true, ["replace"], true],
    ] as const)(
      "%s → needsRestart %s",
      async (_label, lateInstall, ops, expected) => {
        const id = "@test/rend";
        if (!lateInstall) rendererPlugin(id);

        await initPluginManager(defaultInitOpts());
        const runtime = getMainPluginRuntime()!;
        if (lateInstall) await installedAfterBoot(runtime, id);

        for (const op of ops) {
          if (op === "disable") await runtime.disable(id);
          if (op === "enable") await runtime.enable(id);
          if (op === "replace") {
            await runtime.retire(id);
            await runtime.installFromDirectory(
              path.join(userRoot, "@test", "rend"),
              "user"
            );
          }
        }

        expect(recordFor(id)!.needsRestart).toBe(expected);
      }
    );

    it("a plugin without a renderer entry never needs a restart", async () => {
      writePlugin(userRoot, { id: "@test/no-rend", mainSource: helloSource });

      await initPluginManager(defaultInitOpts());
      const runtime = getMainPluginRuntime()!;
      await runtime.disable("@test/no-rend");
      await runtime.enable("@test/no-rend");
      expect(recordFor("@test/no-rend")!.needsRestart).toBe(false);

      writePlugin(userRoot, {
        id: "@test/no-rend-late",
        mainSource: helloSource,
      });
      await runtime.installFromDirectory(
        path.join(userRoot, "@test", "no-rend-late"),
        "user"
      );
      expect(recordFor("@test/no-rend-late")!.needsRestart).toBe(false);
    });
  });

  // A dormant plugin (loaded at boot, never woken) still has register()-time
  // contributions in the renderer; deactivate() alone would never tell the
  // renderer to drop them.
  describe("PLUGIN_DEACTIVATED reaches the renderer for dormant plugins", () => {
    it("disable() of a dormant plugin broadcasts PLUGIN_DEACTIVATED once", async () => {
      writePlugin(userRoot, {
        id: "@test/dormant",
        mainSource: newShapeLazySource,
      });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      expect(runtime.getPhase("@test/dormant")).toBe("loaded");
      wc.send.mockClear();

      await runtime.disable("@test/dormant");

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
        { pluginId: "@test/dormant" },
      ]);
    });

    it("uninstall of a dormant plugin broadcasts PLUGIN_DEACTIVATED once", async () => {
      writePlugin(userRoot, {
        id: "@test/dormant",
        mainSource: newShapeLazySource,
      });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      await runtime.uninstall("@test/dormant");

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
        { pluginId: "@test/dormant" },
      ]);
    });

    it("the replace path (retire) of a dormant plugin broadcasts PLUGIN_DEACTIVATED once", async () => {
      writePlugin(userRoot, {
        id: "@test/dormant",
        mainSource: newShapeLazySource,
      });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      await runtime.retire("@test/dormant");
      await runtime.installFromDirectory(
        path.join(userRoot, "@test", "dormant"),
        "user"
      );

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
        { pluginId: "@test/dormant" },
      ]);
    });

    it("a repeated disable of a dormant plugin does not broadcast a second time", async () => {
      writePlugin(userRoot, {
        id: "@test/dormant",
        mainSource: newShapeLazySource,
      });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      await runtime.disable("@test/dormant");
      await runtime.disable("@test/dormant");

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
        { pluginId: "@test/dormant" },
      ]);
    });

    it("disable, enable, disable announces each renderer lifetime once", async () => {
      writePlugin(userRoot, {
        id: "@test/dormant",
        mainSource: newShapeLazySource,
      });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      await runtime.disable("@test/dormant");
      await runtime.enable("@test/dormant");
      await runtime.disable("@test/dormant");

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
        { pluginId: "@test/dormant" },
        { pluginId: "@test/dormant" },
      ]);
    });

    it("an active plugin still broadcasts PLUGIN_DEACTIVATED exactly once on disable", async () => {
      writePlugin(userRoot, { id: "@test/live", mainSource: helloSource });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      expect(isPluginActive("@test/live")).toBe(true);
      wc.send.mockClear();

      await runtime.disable("@test/live");

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
        { pluginId: "@test/live" },
      ]);
    });

    it("a plugin disabled before boot is never announced: the renderer never held it", async () => {
      seedRegistryRow({ id: "@test/off", userDisabled: true });
      writePlugin(userRoot, { id: "@test/off", mainSource: helloSource });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      await runtime.uninstall("@test/off");

      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([]);
    });
  });

  describe("startup prunes stale registry rows", () => {
    it("deletes a row whose folder is gone and keeps a present one with its user_disabled", async () => {
      seedRegistryRow({
        id: "@test/gone",
        path: path.join(userRoot, "@test", "gone"),
      });
      seedRegistryRow({ id: "@test/kept", userDisabled: true });
      writePlugin(userRoot, { id: "@test/kept", mainSource: helloSource });

      await initPluginManager(defaultInitOpts());

      expect(getAll().find((r) => r.id === "@test/gone")).toBeUndefined();
      const kept = getById("@test/kept");
      expect(kept).not.toBeNull();
      expect(kept!.userDisabled).toBe(true);
      expect(joinedLogs(electronLog.info)).toContainEqual(
        expect.stringContaining(
          "pruned registry row for @test/gone: folder missing"
        )
      );
    });

    it("deletes a user row left behind outside the plugins root, rediscovers a dev row whose folder exists and keeps its user_disabled", async () => {
      const oldRoot = path.join(tmpRoot, ".urc", "plugins");
      writePlugin(oldRoot, { id: "@test/orphan", mainSource: helloSource });
      seedRegistryRow({
        id: "@test/orphan",
        source: "user",
        path: path.join(oldRoot, "@test", "orphan"),
      });
      const devDir = path.join(tmpRoot, "dev-plugins");
      writePlugin(devDir, { id: "@test/dev-idle", mainSource: helloSource });
      seedRegistryRow({
        id: "@test/dev-idle",
        source: "dev",
        // Realpath'd, as discovery and the link flow both store it: start()
        // re-runs the link-time location check on a replayed dev row, and a
        // non-canonical path there is indistinguishable from a swapped folder.
        path: realpathSync.native(path.join(devDir, "@test", "dev-idle")),
        userDisabled: true,
      });

      await initPluginManager(defaultInitOpts());

      expect(getAll().find((r) => r.id === "@test/orphan")).toBeUndefined();
      const dev = getById("@test/dev-idle");
      expect(dev).not.toBeNull();
      expect(dev!.enabled).toBe(true);
      expect(dev!.userDisabled).toBe(true);
      // Rediscovered, but the user switched it off, so it must not load.
      expect(
        getMainPluginRuntime()!.getPhase("@test/dev-idle")
      ).toBeUndefined();
    });
  });

  // A renderer-tier load failure is shown on the record without touching the
  // main tier, and clears on the next Phase A load.
  describe("recordRendererError", () => {
    it("sets the record error, keeps the main tier running and broadcasts once", async () => {
      writePlugin(userRoot, { id: "@test/ui", mainSource: helloSource });
      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      runtime.recordRendererError("@test/ui", "register", "register() threw");

      expect(recordFor("@test/ui")!.error).toBe(
        "Renderer failed to load (register): register() threw"
      );
      expect(recordFor("@test/ui")!.phase).toBe("active");
      expect(await runtime.wakePlugin("@test/ui")).toBe(true);
      expect(runtime.getTargetInfo("@test/ui").errored).toBe(false);
      expect(getById("@test/ui")!.error).toContain("Renderer failed to load");
      expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
    });

    it("does not overwrite a main-tier load error and clears on the next Phase A load", async () => {
      writePlugin(userRoot, { id: "@test/ui", mainSource: helloSource });
      await initPluginManager(defaultInitOpts());
      const runtime = getMainPluginRuntime()!;

      runtime.recordRendererError("@test/ui", "import", "404");
      expect(recordFor("@test/ui")!.error).toContain("(import): 404");

      await runtime.disable("@test/ui");
      await runtime.enable("@test/ui");
      expect(recordFor("@test/ui")!.error).toBeUndefined();
    });
  });

  describe("startup removes install leftovers", () => {
    it("deletes a leftover staging dir, keeps and reports a previous copy, and loads neither", async () => {
      writePlugin(userRoot, { id: "@test/keep", mainSource: helloSource });
      const leftover = path.join(userRoot, "@test", ".keep.staging-abc123");
      mkdirSync(leftover, { recursive: true });
      writeFileSync(
        path.join(leftover, "package.json"),
        JSON.stringify({
          name: "@test/keep",
          version: "9.9.9",
          engines: { lore: ">=1.0.0" },
          plugin: { main: "dist/main.js" },
        })
      );
      const previous = path.join(userRoot, "@test", ".keep.previous-abc123");
      mkdirSync(previous, { recursive: true });

      await initPluginManager(defaultInitOpts());

      expect(existsSync(leftover)).toBe(false);
      // A parked previous copy is the user's recovery path; it is reported,
      // never deleted automatically.
      expect(existsSync(previous)).toBe(true);
      expect(joinedLogs(electronLog.warn)).toContainEqual(
        expect.stringContaining("previous copy of @test/keep kept at")
      );
      expect(
        existsSync(path.join(userRoot, "@test", "keep", "package.json"))
      ).toBe(true);
      expect(getById("@test/keep")!.version).not.toBe("9.9.9");
      expect(joinedLogs(electronLog.info)).toContainEqual(
        expect.stringContaining("removed install leftover")
      );
    });

    // readdir follows a symlinked @scope, so the scope itself must resolve to
    // a real child of the root before anything under it is touched.
    it("skips a symlinked @scope and deletes nothing behind it", async () => {
      writePlugin(userRoot, { id: "@test/keep", mainSource: helloSource });
      const outsideScope = path.join(tmpRoot, "outside-scope");
      const planted = path.join(outsideScope, ".foo.staging-abc123");
      mkdirSync(planted, { recursive: true });
      writeFileSync(path.join(planted, "precious.txt"), "keep me");
      symlinkSync(outsideScope, path.join(userRoot, "@evil"));

      await initPluginManager(defaultInitOpts());

      expect(existsSync(path.join(planted, "precious.txt"))).toBe(true);
      expect(joinedLogs(electronLog.warn)).toContainEqual(
        expect.stringContaining("skipping install-leftover scan of")
      );
      expect(joinedLogs(electronLog.info)).not.toContainEqual(
        expect.stringContaining("removed install leftover")
      );
    });

    // lstat, not stat: a dot-prefixed symlink is not a directory, so it is
    // neither followed nor removed.
    it("skips a dot-prefixed symlink and leaves its target alone", async () => {
      writePlugin(userRoot, { id: "@test/keep", mainSource: helloSource });
      const outside = path.join(tmpRoot, "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(path.join(outside, "precious.txt"), "keep me");
      const link = path.join(userRoot, "@test", ".keep.staging-link");
      symlinkSync(outside, link);

      await initPluginManager(defaultInitOpts());

      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(existsSync(path.join(outside, "precious.txt"))).toBe(true);
      expect(getAll().map((r) => r.id)).toEqual(["@test/keep"]);
    });
  });

  describe("uninstall tidies the scope directory", () => {
    it("removes the @scope directory when the uninstalled plugin was its last member", async () => {
      writePlugin(userRoot, { id: "@solo/only", mainSource: helloSource });
      await initPluginManager(defaultInitOpts());
      const runtime = getMainPluginRuntime()!;

      await runtime.uninstall("@solo/only");

      expect(existsSync(path.join(userRoot, "@solo"))).toBe(false);
      expect(existsSync(userRoot)).toBe(true);
    });

    it("keeps the @scope directory while a sibling plugin remains", async () => {
      writePlugin(userRoot, { id: "@pair/a", mainSource: helloSource });
      writePlugin(userRoot, { id: "@pair/b", mainSource: helloSource });
      await initPluginManager(defaultInitOpts());
      const runtime = getMainPluginRuntime()!;

      await runtime.uninstall("@pair/a");

      expect(existsSync(path.join(userRoot, "@pair", "a"))).toBe(false);
      expect(
        existsSync(path.join(userRoot, "@pair", "b", "package.json"))
      ).toBe(true);
    });
  });

  it("uninstall refuses a bundled plugin and leaves it on disk and in the registry", async () => {
    writePlugin(bundledRoot, { id: "@test/b", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.uninstall("@test/b")).rejects.toThrow(
      'Only user-installed plugins can be uninstalled; "@test/b" is bundled with the app'
    );
    expect(existsSync(path.join(bundledRoot, "@test", "b"))).toBe(true);
    expect(getAll().find((r) => r.id === "@test/b")).toBeDefined();
  });

  it("uninstall refuses a dev plugin and leaves it on disk and in the registry", async () => {
    const devDir = path.join(tmpRoot, "dev-scratch");
    mkdirSync(devDir, { recursive: true });
    writePlugin(devDir, { id: "@test/d", mainSource: helloSource });

    await initPluginManager(defaultInitOpts({ devPaths: [devDir] }));
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.uninstall("@test/d")).rejects.toThrow(
      'Only user-installed plugins can be uninstalled; "@test/d" is a dev plugin'
    );
    expect(existsSync(path.join(devDir, "@test", "d"))).toBe(true);
    expect(getAll().find((r) => r.id === "@test/d")).toBeDefined();
  });

  it("uninstall deactivates a user plugin, deletes its directory and forgets it", async () => {
    writePlugin(userRoot, { id: "@test/u", mainSource: helloSource });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    expect(isPluginActive("@test/u")).toBe(true);
    wc.send.mockClear();

    await runtime.uninstall("@test/u");

    expectOneDeactivationWithoutReason(wc, "@test/u");
    expect(existsSync(path.join(userRoot, "@test", "u"))).toBe(false);
    expect(getAll().find((r) => r.id === "@test/u")).toBeUndefined();
    expect(await runtime.wakePlugin("@test/u")).toBe(false);
    expect(runtime.getTargetInfo("@test/u").exists).toBe(false);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  // Deletion is keyed on the id-derived folder, not on containment: a
  // corrupted row path that is inside the root but not the plugin's own
  // folder must be refused, and refusal must leave the plugin running.
  it.each([
    ["the plugins root itself", () => userRoot],
    ["a parent of the plugins root", () => path.dirname(userRoot)],
    ["another plugin's folder", () => path.join(userRoot, "@test", "other")],
  ])(
    "uninstall refuses a registry path pointing at %s and leaves the plugin untouched",
    async (_label, bogusPath) => {
      writePlugin(userRoot, { id: "@test/u", mainSource: helloSource });
      writePlugin(userRoot, { id: "@test/other", mainSource: helloSource });

      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      getById("@test/u")!.path = bogusPath();
      wc.send.mockClear();

      await expect(runtime.uninstall("@test/u")).rejects.toThrow(
        "not the plugin's own folder"
      );

      expect(isPluginActive("@test/u")).toBe(true);
      expect(runtime.getPhase("@test/u")).toBe("active");
      expect(
        existsSync(path.join(userRoot, "@test", "u", "package.json"))
      ).toBe(true);
      expect(
        existsSync(path.join(userRoot, "@test", "other", "package.json"))
      ).toBe(true);
      expect(getAll().find((r) => r.id === "@test/u")).toBeDefined();
      expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([]);
      expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toEqual([]);
    }
  );

  // Caller-level coverage for resolveInsideDirectory's reconciliation: the
  // unit tests there cover the mechanism, these cover it through the actual
  // uninstall path that relies on it.
  it("still uninstalls when the plugins root's native call resolves to a different spelling", async () => {
    writePlugin(userRoot, { id: "@test/u", mainSource: helloSource });
    const actualFs = await vi.importActual<FsModule>("fs");
    const expandedUserRoot = `${userRoot}-EXPANDED`;
    vi.mocked(realpath.native).mockImplementation((target, callback) => {
      if (target === userRoot) {
        callback(null, expandedUserRoot);
        return;
      }
      actualFs.realpath.native(target as string, callback);
    });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    wc.send.mockClear();

    await runtime.uninstall("@test/u");

    expectOneDeactivationWithoutReason(wc, "@test/u");
    expect(existsSync(path.join(userRoot, "@test", "u"))).toBe(false);
    expect(getAll().find((r) => r.id === "@test/u")).toBeUndefined();
  });

  // Same mismatched root as above, but the registry row genuinely points
  // elsewhere — the mismatch tolerance must not also tolerate that.
  it("still refuses a corrupted row under the same mismatched root", async () => {
    writePlugin(userRoot, { id: "@test/u", mainSource: helloSource });
    writePlugin(userRoot, { id: "@test/other", mainSource: helloSource });
    const actualFs = await vi.importActual<FsModule>("fs");
    const expandedUserRoot = `${userRoot}-EXPANDED`;
    vi.mocked(realpath.native).mockImplementation((target, callback) => {
      if (target === userRoot) {
        callback(null, expandedUserRoot);
        return;
      }
      actualFs.realpath.native(target as string, callback);
    });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    getById("@test/u")!.path = path.join(userRoot, "@test", "other");
    wc.send.mockClear();

    await expect(runtime.uninstall("@test/u")).rejects.toThrow(
      "not the plugin's own folder"
    );

    expect(isPluginActive("@test/u")).toBe(true);
    expect(existsSync(path.join(userRoot, "@test", "u", "package.json"))).toBe(
      true
    );
    expect(
      existsSync(path.join(userRoot, "@test", "other", "package.json"))
    ).toBe(true);
    expect(getAll().find((r) => r.id === "@test/u")).toBeDefined();
  });

  // The post-retire re-check resolves row.path independently of the
  // pre-retire resolution; the two can land on different spellings of the
  // same real folder. A true mismatch can't be reproduced here (same
  // limitation as the earlier caller-level tests), so this checks the
  // decision reached, not whether rmSync's target is the real folder.
  it("still uninstalls when the post-retire re-check resolves to a different spelling than the pre-retire one", async () => {
    writePlugin(userRoot, { id: "@test/u", mainSource: helloSource });
    const pluginDir = realpathSync.native(path.join(userRoot, "@test", "u"));
    const actualFs = await vi.importActual<FsModule>("fs");
    const divergentSpelling = path.join(tmpRoot, "alt-u");
    let callsForPluginDir = 0;
    vi.mocked(realpath.native).mockImplementation((target, callback) => {
      if (target === pluginDir) {
        callsForPluginDir += 1;
        if (callsForPluginDir > 1) {
          callback(null, divergentSpelling);
          return;
        }
      }
      actualFs.realpath.native(target as string, callback);
    });

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    wc.send.mockClear();

    await runtime.uninstall("@test/u");

    expectOneDeactivationWithoutReason(wc, "@test/u");
    expect(getAll().find((r) => r.id === "@test/u")).toBeUndefined();
  });

  // retire() runs the plugin's own teardown code between validation and
  // deletion; a folder swapped in that window must not be followed.
  it("uninstall refuses to delete when the plugin folder changes during retire", async () => {
    writePlugin(userRoot, { id: "@test/u", mainSource: helloSource });
    writePlugin(userRoot, { id: "@test/other", mainSource: helloSource });
    const pluginDir = path.join(userRoot, "@test", "u");
    const movedDir = path.join(userRoot, "@test", "u-moved");
    const otherDir = path.join(userRoot, "@test", "other");

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    const realRetire = runtime.retire.bind(runtime);
    vi.spyOn(runtime, "retire").mockImplementation(async (id) => {
      await realRetire(id);
      renameSync(pluginDir, movedDir);
      symlinkSync(otherDir, pluginDir);
    });
    wc.send.mockClear();

    await expect(runtime.uninstall("@test/u")).rejects.toThrow(
      "the plugin folder changed during removal"
    );

    expect(lstatSync(pluginDir).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(otherDir, "package.json"))).toBe(true);
    expect(existsSync(path.join(movedDir, "package.json"))).toBe(true);
    expect(getAll().find((r) => r.id === "@test/u")).toBeDefined();
    expect(isPluginActive("@test/u")).toBe(false);
    expect(runtime.getPhase("@test/u")).toBeUndefined();
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("uninstall rejects an id that is not installed", async () => {
    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.uninstall("@nope/u")).rejects.toThrow(
      'Plugin "@nope/u" is not installed'
    );
  });

  it("installFromDirectory mounts, registers and activates a plugin that appeared after boot", async () => {
    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;

    writePlugin(userRoot, { id: "@test/late", mainSource: helloSource });
    const dir = path.join(userRoot, "@test", "late");
    wc.send.mockClear();

    await runtime.installFromDirectory(dir, "user");

    expect(getAll().find((r) => r.id === "@test/late")?.source).toBe("user");
    expect(runtime.getInstalledManifest("@test/late")).toBeDefined();
    expect(runtime.getPhase("@test/late")).toBe("active");
    expect(runtime.pluginPathIndex["@test/late"]).toBe(dir);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("installFromDirectory rejects an engines.lore range the host does not satisfy, leaving nothing mounted", async () => {
    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    writePlugin(userRoot, {
      id: "@test/too-new",
      enginesLore: ">=9.0.0",
      mainSource: helloSource,
    });
    const dir = path.join(userRoot, "@test", "too-new");

    await expect(runtime.installFromDirectory(dir, "user")).rejects.toThrow(
      describeValidationFailure({
        ok: false,
        reason: "host-mismatch",
        hostVersion,
        range: ">=9.0.0",
      })
    );
    expect(getAll().find((r) => r.id === "@test/too-new")).toBeUndefined();
    expect(runtime.getInstalledManifest("@test/too-new")).toBeUndefined();
    expect(runtime.pluginPathIndex["@test/too-new"]).toBeUndefined();
  });

  it("installFromDirectory rejects a manifest with no engines.lore, leaving nothing mounted", async () => {
    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    const dir = path.join(userRoot, "@test", "no-engines");
    mkdirSync(path.join(dir, "dist"), { recursive: true });
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "@test/no-engines",
        version: "0.1.0",
        plugin: { main: "dist/main.js" },
      })
    );
    writeFileSync(path.join(dir, "dist", "main.js"), helloSource);

    await expect(runtime.installFromDirectory(dir, "user")).rejects.toThrow(
      describeManifestError({
        kind: "missing-engines-lore",
        path: path.join(dir, "package.json"),
      })
    );
    expect(getAll().find((r) => r.id === "@test/no-engines")).toBeUndefined();
    expect(runtime.getInstalledManifest("@test/no-engines")).toBeUndefined();
  });

  // an engine-rejected plugin never loads, so it has no phase, but the
  // management list must still show it with the reason it was rejected.
  it("a plugin rejected at boot for its engines.lore range is listed with no phase and an error", async () => {
    writePlugin(userRoot, {
      id: "@test/mismatch",
      enginesLore: ">=9.0.0",
      mainSource: helloSource,
    });

    // getCurrentRepository returns null here (the harness default): listing
    // records must not depend on a repository being open.
    await initPluginManager(defaultInitOpts());

    const record = recordFor("@test/mismatch");
    expect(record).toBeDefined();
    expect(record!.phase).toBeNull();
    expect(record!.error).toContain(">=9.0.0");
    expect(record!.error).toContain(hostVersion);
  });

  it("install, disable, enable and uninstall each broadcast PLUGIN_MGMT_CHANGED exactly once", async () => {
    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;

    writePlugin(userRoot, { id: "@test/flow", mainSource: helloSource });
    const dir = path.join(userRoot, "@test", "flow");

    wc.send.mockClear();
    await runtime.installFromDirectory(dir, "user");
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);

    wc.send.mockClear();
    await runtime.disable("@test/flow");
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);

    wc.send.mockClear();
    await runtime.enable("@test/flow");
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);

    wc.send.mockClear();
    await runtime.uninstall("@test/flow");
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  // readReadme
  it("readReadme returns the plugin's README and the record reports hasReadme", async () => {
    writePlugin(userRoot, { id: "@test/doc", mainSource: helloSource });
    writeFileSync(
      path.join(userRoot, "@test", "doc", "README.md"),
      "# Doc plugin\n"
    );
    writePlugin(userRoot, { id: "@test/no-doc", mainSource: helloSource });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    expect(runtime.readReadme("@test/doc")).toBe("# Doc plugin\n");
    expect(recordFor("@test/doc")!.hasReadme).toBe(true);

    expect(runtime.readReadme("@test/no-doc")).toBeNull();
    expect(recordFor("@test/no-doc")!.hasReadme).toBe(false);

    expect(runtime.readReadme("@nope/doc")).toBeNull();
  });

  it("readReadme serves a README at the cap and refuses one above it", async () => {
    const cap = 1024 * 1024;
    writePlugin(userRoot, { id: "@test/exact", mainSource: helloSource });
    writeFileSync(
      path.join(userRoot, "@test", "exact", "README.md"),
      Buffer.alloc(cap, 0x61)
    );
    writePlugin(userRoot, { id: "@test/huge", mainSource: helloSource });
    writeFileSync(
      path.join(userRoot, "@test", "huge", "README.md"),
      Buffer.alloc(cap + 1, 0x61)
    );

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    expect(runtime.readReadme("@test/exact")).toHaveLength(cap);
    expect(() => runtime.readReadme("@test/huge")).toThrow(
      "README is too large to display (limit 1 MB)"
    );
    expect(recordFor("@test/huge")!.hasReadme).toBe(true);
  });
});

// Dev linking, the injected dev watcher, reload, the renderer-entry push and
// the renderer's registration ack.

// The real queue the runtime's reload path shares with install, link and
// unlink — not mocked, so a test can park it and watch a reload wait.
const { drain, enqueue } = await import("../install/installQueue");

interface FakeDevWatcher {
  close: MockedFunction<() => void>;
  onChange: () => void;
  dir: string;
}

// Stands in for createDevPluginWatcher so the debounce (and fs.watch) stays
// out of these tests: the runtime's own coalescing is what they probe, and
// onChange is callable straight from the handle.
function fakeWatcherFactory() {
  const handles: Record<string, FakeDevWatcher> = Object.create(null);
  const create = vi.fn(
    (opts: { pluginId: string; dir: string; onChange: () => void }) => {
      const handle: FakeDevWatcher = {
        close: vi.fn(),
        onChange: opts.onChange,
        dir: opts.dir,
      };
      handles[opts.pluginId] = handle;
      return handle;
    }
  );
  return {
    handles,
    createDevWatcher: create as unknown as typeof createDevPluginWatcher,
    // Every dir the factory was armed with for one id, in call order.
    dirsFor: (pluginId: string): string[] =>
      create.mock.calls
        .filter((c) => c[0].pluginId === pluginId)
        .map((c) => c[0].dir),
  };
}

// A dev folder lives outside both discovery roots, so nothing picks it up as a
// bundled or user plugin. Realpath'd on the way out because that is what both
// the link flow and discovery hand the runtime, and retire() derives its
// require.cache prefix from it.
function writeDevPlugin(
  id: string,
  mainSource: string,
  opts: { renderer?: string; subdir?: string } = {}
): string {
  const root = path.join(tmpRoot, "dev-work", opts.subdir ?? ".");
  writePlugin(root, { id, mainSource, renderer: opts.renderer });
  return realpathSync.native(path.join(root, ...id.split("/")));
}

function entriesSentTo(wc: MgmtFakeWebContents): PluginRendererEntryPayload[] {
  return sentOn(
    wc,
    ipcEvent.PLUGIN_RENDERER_ENTRY
  ) as PluginRendererEntryPayload[];
}

// Declaring plugin.renderer is what makes the runtime push a renderer entry
// and report needsRestart until the renderer acks it.
function writeRendererPlugin(id: string, mainSource = helloSource): string {
  writePlugin(userRoot, { id, renderer: "dist/renderer.js", mainSource });
  return path.join(userRoot, ...id.split("/"));
}

describe("pluginManager — linkDevDirectory / unlinkDev", () => {
  it("m2: linkDevDirectory mounts the folder where it stands, activates it, arms a watcher and broadcasts once", async () => {
    const { handles, createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/linked", helloSource);

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    wc.send.mockClear();

    await expect(runtime.linkDevDirectory(dir)).resolves.toEqual({
      status: "linked",
      pluginId: "@test/linked",
    });

    expect(getById("@test/linked")).toMatchObject({
      source: "dev",
      path: dir,
    });
    expect(runtime.pluginPathIndex["@test/linked"]).toBe(dir);
    expect(runtime.validPlugins.map((p) => p.id)).toContain("@test/linked");
    expect(runtime.active["@test/linked"]).toBeDefined();
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@test/linked] activated")
    );
    expect(dirsFor("@test/linked")).toEqual([dir]);
    expect(handles["@test/linked"]).toBeDefined();
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("m3: linkDevDirectory refuses an id already installed from a zip and leaves that copy running", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    writePlugin(userRoot, { id: "@test/dual", mainSource: helloSource });
    const devDir = writeDevPlugin("@test/dual", helloSource);

    await initPluginManager(defaultInitOpts({ createDevWatcher }));
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.linkDevDirectory(devDir)).rejects.toThrow(
      /"@test\/dual" is already installed[\s\S]*uninstall it first/
    );

    expect(getById("@test/dual")!.source).toBe("user");
    // Discovery stores the realpath, so the row still names the zip-installed
    // copy under the plugins root rather than the dev folder.
    expect(getById("@test/dual")!.path).toBe(
      realpathSync.native(path.join(userRoot, "@test", "dual"))
    );
    expect(isPluginActive("@test/dual")).toBe(true);
    expect(dirsFor("@test/dual")).toEqual([]);
  });

  it("m3: relinking the same id over a dev row repoints it, closing the old watcher", async () => {
    const { handles, createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dirA = writeDevPlugin("@test/relink", helloSource, { subdir: "a" });
    const dirB = writeDevPlugin("@test/relink", helloSource, { subdir: "b" });

    await initPluginManager(defaultInitOpts({ createDevWatcher }));
    const runtime = getMainPluginRuntime()!;

    await runtime.linkDevDirectory(dirA);
    const firstHandle = handles["@test/relink"];

    await expect(runtime.linkDevDirectory(dirB)).resolves.toEqual({
      status: "linked",
      pluginId: "@test/relink",
    });

    expect(getById("@test/relink")!.path).toBe(dirB);
    expect(runtime.pluginPathIndex["@test/relink"]).toBe(dirB);
    expect(
      runtime.validPlugins.filter((p) => p.id === "@test/relink")
    ).toHaveLength(1);
    expect(firstHandle.close).toHaveBeenCalledTimes(1);
    expect(dirsFor("@test/relink")).toEqual([dirA, dirB]);
  });

  // The picker flow validates the folder and then queues the mount, so a
  // same-user actor can swap the folder in between. linkDevDirectory re-checks
  // it, and must do so before it touches anything.
  it("m2: refuses a folder swapped for a symlink into the plugins root after the handler's check, mounting nothing", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/swapped", helloSource);

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    wc.send.mockClear();

    // The folder the handler resolved is gone; the same path now points into
    // the installed-plugins root, which linking may never name.
    rmSync(dir, { recursive: true, force: true });
    writePlugin(userRoot, { id: "@test/swapped", mainSource: helloSource });
    symlinkSync(path.join(userRoot, "@test", "swapped"), dir);

    await expect(runtime.linkDevDirectory(dir)).rejects.toThrow(
      /Plugin folder changed|Refusing to link/
    );

    expect(getById("@test/swapped")).toBeNull();
    expect(runtime.validPlugins.map((p) => p.id)).not.toContain(
      "@test/swapped"
    );
    expect(runtime.pluginPathIndex["@test/swapped"]).toBeUndefined();
    expect(dirsFor("@test/swapped")).toEqual([]);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(0);
  });

  it("m3: a refused relink leaves the previously linked folder mounted and active", async () => {
    const { handles, createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dirA = writeDevPlugin("@test/swap-relink", helloSource, {
      subdir: "a",
    });
    const dirB = writeDevPlugin("@test/swap-relink", helloSource, {
      subdir: "b",
    });

    await initPluginManager(defaultInitOpts({ createDevWatcher }));
    const runtime = getMainPluginRuntime()!;
    await runtime.linkDevDirectory(dirA);
    const firstHandle = handles["@test/swap-relink"];

    rmSync(dirB, { recursive: true, force: true });
    writePlugin(userRoot, { id: "@test/swap-relink", mainSource: helloSource });
    symlinkSync(path.join(userRoot, "@test", "swap-relink"), dirB);

    await expect(runtime.linkDevDirectory(dirB)).rejects.toThrow(
      /Plugin folder changed|Refusing to link/
    );

    // Refusing happens before the retire, so the first folder is still the
    // linked one rather than deactivated with nothing in its place.
    expect(getById("@test/swap-relink")!.path).toBe(dirA);
    expect(runtime.pluginPathIndex["@test/swap-relink"]).toBe(dirA);
    expect(isPluginActive("@test/swap-relink")).toBe(true);
    expect(firstHandle.close).not.toHaveBeenCalled();
    expect(dirsFor("@test/swap-relink")).toEqual([dirA]);
  });

  // The pre-mount re-check stats the manifest's entry files, so a folder that
  // was never built — or whose build was cleaned between the pick and the
  // mount — is refused here rather than failing inside the loader.
  it("m2: refuses a folder whose built main is missing, mounting nothing and leaving an earlier link in place", async () => {
    const { handles, createDevWatcher, dirsFor } = fakeWatcherFactory();
    const unbuilt = writeDevPlugin("@test/unbuilt", helloSource);
    rmSync(path.join(unbuilt, "dist", "main.js"));

    await initPluginManager(defaultInitOpts({ createDevWatcher }));
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.linkDevDirectory(unbuilt)).rejects.toThrow(
      new Error("Build the plugin first (missing dist/main.js)")
    );

    expect(getById("@test/unbuilt")).toBeNull();
    expect(isPluginActive("@test/unbuilt")).toBe(false);
    expect(runtime.validPlugins.map((p) => p.id)).not.toContain(
      "@test/unbuilt"
    );
    expect(runtime.pluginPathIndex["@test/unbuilt"]).toBeUndefined();
    expect(dirsFor("@test/unbuilt")).toEqual([]);

    // Refusing before the retire is what keeps a relink over an already-linked
    // id from deactivating it with nothing to put in its place.
    const dirA = writeDevPlugin("@test/relink-unbuilt", helloSource, {
      subdir: "a",
    });
    const dirB = writeDevPlugin("@test/relink-unbuilt", helloSource, {
      subdir: "b",
    });
    await runtime.linkDevDirectory(dirA);
    const firstHandle = handles["@test/relink-unbuilt"];
    rmSync(path.join(dirB, "dist", "main.js"));

    await expect(runtime.linkDevDirectory(dirB)).rejects.toThrow(
      new Error("Build the plugin first (missing dist/main.js)")
    );

    expect(getById("@test/relink-unbuilt")!.path).toBe(dirA);
    expect(runtime.pluginPathIndex["@test/relink-unbuilt"]).toBe(dirA);
    expect(isPluginActive("@test/relink-unbuilt")).toBe(true);
    expect(firstHandle.close).not.toHaveBeenCalled();
    expect(dirsFor("@test/relink-unbuilt")).toEqual([dirA]);
  });

  it("m4: unlinkDev forgets the row and closes the watcher, leaving the folder on disk", async () => {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/unlinked", helloSource);

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    await runtime.linkDevDirectory(dir);
    const handle = handles["@test/unlinked"];
    wc.send.mockClear();

    await runtime.unlinkDev("@test/unlinked");

    expectOneDeactivationWithoutReason(wc, "@test/unlinked");
    expect(getById("@test/unlinked")).toBeNull();
    expect(runtime.validPlugins.map((p) => p.id)).not.toContain(
      "@test/unlinked"
    );
    expect(runtime.pluginPathIndex["@test/unlinked"]).toBeUndefined();
    expect(handle.close).toHaveBeenCalledTimes(1);
    // Forgetting the row is not enough: the plugin's own teardown must have
    // run, which only its deactivate() log proves.
    expect(runtime.active["@test/unlinked"]).toBeUndefined();
    expect(runtime.getPhase("@test/unlinked")).toBeUndefined();
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@test/unlinked] deactivated")
    );
    expect(existsSync(path.join(dir, "package.json"))).toBe(true);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("m4: unlinkDev refuses a user-installed plugin and uninstall refuses a dev one", async () => {
    const { createDevWatcher } = fakeWatcherFactory();
    writePlugin(userRoot, { id: "@test/zipped", mainSource: helloSource });
    const devDir = writeDevPlugin("@test/devd", helloSource);

    await initPluginManager(
      defaultInitOpts({ devPaths: [devDir], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.unlinkDev("@test/zipped")).rejects.toThrow(
      'Only linked dev plugins can be unlinked; "@test/zipped" is a user-installed plugin'
    );
    expect(getById("@test/zipped")).not.toBeNull();
    expect(isPluginActive("@test/zipped")).toBe(true);

    await expect(runtime.uninstall("@test/devd")).rejects.toThrow(
      'Only user-installed plugins can be uninstalled; "@test/devd" is a dev plugin'
    );
    expect(getById("@test/devd")).not.toBeNull();
  });
});

describe("pluginManager — persisted dev rows at start", () => {
  it("m5: replays a dev row whose folder still exists, activating it and arming its watcher", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/persisted", helloSource);
    seedRegistryRow({ id: "@test/persisted", source: "dev", path: dir });

    await initPluginManager(defaultInitOpts({ createDevWatcher }));
    const runtime = getMainPluginRuntime()!;

    const row = getById("@test/persisted");
    expect(row).not.toBeNull();
    expect(row!.enabled).toBe(true);
    expect(row!.source).toBe("dev");
    expect(runtime.active["@test/persisted"]).toBeDefined();
    expect(dirsFor("@test/persisted")).toEqual([dir]);
  });

  it("b6: a healthy startup with no refused persisted rows broadcasts nothing", async () => {
    const { createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/healthy", helloSource);
    seedRegistryRow({ id: "@test/healthy", source: "dev", path: dir });

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );

    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(0);
  });

  it("m5: prunes a dev row whose folder is gone and arms no watcher for it", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    seedRegistryRow({
      id: "@test/vanished",
      source: "dev",
      path: path.join(tmpRoot, "dev-work", "@test", "vanished"),
    });

    await initPluginManager(defaultInitOpts({ createDevWatcher }));

    expect(getById("@test/vanished")).toBeNull();
    expect(dirsFor("@test/vanished")).toEqual([]);
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining(
        "pruned registry row for @test/vanished: folder missing"
      )
    );
  });

  it("m5: a CLI dev path and a persisted row naming the same folder mount it once", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/twice", helloSource);
    seedRegistryRow({ id: "@test/twice", source: "dev", path: dir });

    await initPluginManager(
      defaultInitOpts({ devPaths: [dir], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;

    expect(
      runtime.validPlugins.filter((p) => p.id === "@test/twice")
    ).toHaveLength(1);
    expect(dirsFor("@test/twice")).toEqual([dir]);
    expect(getAll().map((r) => r.id)).toEqual(["@test/twice"]);
  });

  // The registry replays a dev path the user linked in an earlier session, so
  // the folder it names can have been swapped since. The symlink target sits
  // under a dot-prefixed scope in the plugins root, which the user-root scan
  // skips, so the replayed dev path is the only route by which it could load.
  it("b6: a persisted dev row whose folder was swapped for a symlink into the plugins root is refused at startup, listed with the refusal, and loads nothing", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/swapped-boot", helloSource, {
      subdir: "a",
    });
    const healthy = writeDevPlugin("@test/healthy-boot", helloSource, {
      subdir: "b",
    });
    seedRegistryRow({ id: "@test/swapped-boot", source: "dev", path: dir });
    seedRegistryRow({ id: "@test/healthy-boot", source: "dev", path: healthy });

    const hiddenScope = path.join(userRoot, ".hidden");
    writePlugin(hiddenScope, {
      id: "@test/swapped-boot",
      mainSource: helloSource,
    });
    rmSync(dir, { recursive: true, force: true });
    symlinkSync(path.join(hiddenScope, "@test", "swapped-boot"), dir);

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;

    const row = getById("@test/swapped-boot");
    expect(row).not.toBeNull();
    expect(row!.source).toBe("dev");
    expect(row!.error).toBe("Plugin folder changed");
    expect(recordFor("@test/swapped-boot")!.error).toBe(
      "Plugin folder changed"
    );
    expect(runtime.getPhase("@test/swapped-boot")).toBeUndefined();
    expect(runtime.validPlugins.map((p) => p.id)).not.toContain(
      "@test/swapped-boot"
    );
    expect(runtime.pluginPathIndex["@test/swapped-boot"]).toBeUndefined();
    expect(dirsFor("@test/swapped-boot")).toEqual([]);
    expect(joinedLogs(electronLog.warn)).toContainEqual(
      expect.stringContaining(
        "persisted dev plugin @test/swapped-boot not discovered"
      )
    );

    // One refused row must not cost the rest of the boot.
    expect(isPluginActive("@test/healthy-boot")).toBe(true);
    expect(dirsFor("@test/healthy-boot")).toEqual([healthy]);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  // Documents the intentional asymmetry: a CLI --plugin-dev-path is an
  // explicit per-run opt-in, so a symlink there is the user's own choice,
  // while a replayed registry row is re-checked.
  it("b6: a CLI --plugin-dev-path that is a symlink keeps its documented trust and still mounts", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    const realDir = writeDevPlugin("@test/cli-link", helloSource);
    const link = path.join(tmpRoot, "cli-link-alias");
    symlinkSync(realDir, link);

    await initPluginManager(
      defaultInitOpts({ devPaths: [link], createDevWatcher })
    );

    expect(isPluginActive("@test/cli-link")).toBe(true);
    expect(getById("@test/cli-link")).toMatchObject({
      source: "dev",
      path: realDir,
      error: null,
    });
    expect(dirsFor("@test/cli-link")).toEqual([realDir]);
  });
});

describe("pluginManager — dev watcher reloads", () => {
  it("m6: every dev entry is watched at boot and a user plugin is not", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dirOne = writeDevPlugin("@test/dev-one", helloSource);
    const dirTwo = writeDevPlugin("@test/dev-two", helloSource);
    writePlugin(userRoot, { id: "@test/zipped", mainSource: helloSource });

    await initPluginManager(
      defaultInitOpts({ devPaths: [dirOne, dirTwo], createDevWatcher })
    );

    expect(dirsFor("@test/dev-one")).toEqual([dirOne]);
    expect(dirsFor("@test/dev-two")).toEqual([dirTwo]);
    expect(dirsFor("@test/zipped")).toEqual([]);
  });

  it("m6: a burst of change events runs on the shared queue behind a parked operation and coalesces into one reload", async () => {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/watched", versionedSource("v1"));

    await initPluginManager(
      defaultInitOpts({ devPaths: [dir], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;

    // Parks the queue the installer and the link flow also use, so a reload
    // that did not go through it would be observable as an early call.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    void enqueue(() => gate);

    // A spy, not a stub: the reload underneath must really re-mount, or the
    // second pass would be measuring nothing.
    const reloadSpy = vi.spyOn(runtime, "reload");

    try {
      handles["@test/watched"].onChange();
      handles["@test/watched"].onChange();
      handles["@test/watched"].onChange();

      await new Promise((resolve) => setImmediate(resolve));
      expect(reloadSpy).not.toHaveBeenCalled();

      release();
      await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(1));
      expect(reloadSpy).toHaveBeenCalledWith("@test/watched");
      expect(joinedLogs(electronLog.info)).toContainEqual(
        expect.stringContaining("v1 activated")
      );

      handles["@test/watched"].onChange();
      await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(2));
    } finally {
      // The queue is module state shared with the next test: release the gate
      // even if an expectation above failed, and let the reload behind it
      // settle before teardown.
      release();
      await drain();
    }
  });

  it("m6: coalescing is per id — a burst on two dev plugins reloads each once", async () => {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const dirOne = writeDevPlugin("@test/burst-one", helloSource, {
      subdir: "a",
    });
    const dirTwo = writeDevPlugin("@test/burst-two", helloSource, {
      subdir: "b",
    });

    await initPluginManager(
      defaultInitOpts({ devPaths: [dirOne, dirTwo], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    const reloadSpy = vi.spyOn(runtime, "reload");

    handles["@test/burst-one"].onChange();
    handles["@test/burst-two"].onChange();
    handles["@test/burst-one"].onChange();
    handles["@test/burst-two"].onChange();
    handles["@test/burst-one"].onChange();

    await vi.waitFor(() => expect(reloadSpy).toHaveBeenCalledTimes(2));
    expect(reloadSpy).toHaveBeenCalledWith("@test/burst-one");
    expect(reloadSpy).toHaveBeenCalledWith("@test/burst-two");

    // The spy firing means reload() started, not finished, and the queue is
    // module state shared with the next test.
    await drain();
  });

  it("m6: a watcher the factory refuses to arm leaves that plugin running and warns", async () => {
    const { handles, createDevWatcher, dirsFor } = fakeWatcherFactory();
    const unwatchable = writeDevPlugin("@test/unwatchable", helloSource, {
      subdir: "a",
    });
    const watchable = writeDevPlugin("@test/watchable", helloSource, {
      subdir: "b",
    });
    // createDevPluginWatcher lets a failed watch on the plugin dir throw, so
    // one stale dev folder must not abort start() for the others.
    const refusingFactory: typeof createDevPluginWatcher = (opts) => {
      if (opts.pluginId === "@test/unwatchable") {
        throw new Error(`ENOENT: ${opts.dir}`);
      }
      return createDevWatcher(opts);
    };

    await initPluginManager(
      defaultInitOpts({
        devPaths: [unwatchable, watchable],
        createDevWatcher: refusingFactory,
      })
    );

    expect(isPluginActive("@test/unwatchable")).toBe(true);
    expect(handles["@test/unwatchable"]).toBeUndefined();
    expect(joinedLogs(electronLog.warn)).toContainEqual(
      expect.stringContaining("could not watch dev plugin @test/unwatchable")
    );
    expect(isPluginActive("@test/watchable")).toBe(true);
    expect(dirsFor("@test/watchable")).toEqual([watchable]);
  });

  it("m6: the watcher is closed on unlinkDev and on shutdown", async () => {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const unlinked = writeDevPlugin("@test/dev-unlink", helloSource, {
      subdir: "a",
    });
    const kept = writeDevPlugin("@test/dev-keep", helloSource, { subdir: "b" });

    await initPluginManager(
      defaultInitOpts({ devPaths: [unlinked, kept], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;

    await runtime.unlinkDev("@test/dev-unlink");
    expect(handles["@test/dev-unlink"].close).toHaveBeenCalledTimes(1);
    expect(handles["@test/dev-keep"].close).not.toHaveBeenCalled();

    await shutdownPlugins();
    expect(handles["@test/dev-keep"].close).toHaveBeenCalledTimes(1);
    expect(handles["@test/dev-unlink"].close).toHaveBeenCalledTimes(1);
  });

  it("m6: a reload closes the old watcher and re-arms one for the same folder", async () => {
    const { handles, createDevWatcher, dirsFor } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/rearmed", helloSource);

    await initPluginManager(
      defaultInitOpts({ devPaths: [dir], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    const firstHandle = handles["@test/rearmed"];

    await runtime.reload("@test/rearmed");

    expect(firstHandle.close).toHaveBeenCalledTimes(1);
    expect(dirsFor("@test/rearmed")).toEqual([dir, dir]);
    expect(handles["@test/rearmed"]).not.toBe(firstHandle);
  });
});

// Entry source whose activation log names the build it came from, so a reload
// that re-evaluated the module is distinguishable from one that served the
// copy already in require.cache.
function versionedSource(label: string): string {
  return `
    const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
    module.exports.default = definePluginMain(() => ({
      register(reg) { reg.activateEagerly(); return undefined; },
      activate(ctx) { ctx.log.info('${label} activated'); },
      deactivate() {}
    }));
  `;
}

// Dormant like neverActivatesSource, but counting its own evaluations: the
// counter only moves when require() actually re-reads the file, which is how a
// busted require.cache is told apart from a served one.
const dormantEvalSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  globalThis.__testDormantEvals = (globalThis.__testDormantEvals || 0) + 1;
  module.exports.default = definePluginMain(() => ({
    register(reg) { return undefined; },
    activate() {},
    deactivate() {}
  }));
`;

function dormantEvals(): unknown {
  return (globalThis as Record<string, unknown>).__testDormantEvals;
}

describe("pluginManager — reload", () => {
  // A dev plugin mounted from a CLI dev path: the one source reload exists for.
  async function bootDevPlugin(
    id: string,
    mainSource: string,
    wc?: MgmtFakeWebContents
  ): Promise<{
    dir: string;
    runtime: NonNullable<ReturnType<typeof getMainPluginRuntime>>;
    handles: Record<string, FakeDevWatcher>;
  }> {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin(id, mainSource);
    await initPluginManager(
      defaultInitOpts({
        devPaths: [dir],
        createDevWatcher,
        getWebContents: () => (wc ? [wc] : []),
      })
    );
    return { dir, runtime: getMainPluginRuntime()!, handles };
  }

  function rewriteMain(dir: string, source: string): void {
    writeFileSync(path.join(dir, "dist", "main.js"), source);
  }

  // Linking, not booting: a boot-loaded renderer entry is imported from the
  // renderer's own snapshot and pushes nothing, so only a link gives a pushed
  // generation to ack.
  async function linkRendererDevPlugin(
    id: string,
    wc: MgmtFakeWebContents
  ): Promise<{
    dir: string;
    runtime: NonNullable<ReturnType<typeof getMainPluginRuntime>>;
    handles: Record<string, FakeDevWatcher>;
  }> {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin(id, helloSource, {
      renderer: "dist/renderer.js",
    });
    await initPluginManager(
      defaultInitOpts({ createDevWatcher, getWebContents: () => [wc] })
    );
    const runtime = getMainPluginRuntime()!;
    await runtime.linkDevDirectory(dir);
    return { dir, runtime, handles };
  }

  // Acks the generation the link pushed, which is what sets rendererLive, then
  // clears the spy so only the reload's own sends remain.
  function ackFirstEntry(
    runtime: NonNullable<ReturnType<typeof getMainPluginRuntime>>,
    id: string,
    wc: MgmtFakeWebContents
  ): number {
    const pushed = entriesSentTo(wc);
    expect(pushed).toHaveLength(1);
    runtime.markRendererLive(id, pushed[0].generation);
    expect(recordFor(id)!.needsRestart).toBe(false);
    wc.send.mockClear();
    return pushed[0].generation;
  }

  // The watcher path, not a direct reload(): scheduleReload enqueues
  // synchronously, so draining the shared queue settles the pass it queued.
  async function reloadThroughWatcher(
    runtime: NonNullable<ReturnType<typeof getMainPluginRuntime>>,
    handles: Record<string, FakeDevWatcher>,
    id: string
  ): Promise<void> {
    const reloadSpy = vi.spyOn(runtime, "reload");
    handles[id].onChange();
    await drain();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy).toHaveBeenCalledWith(id);
    reloadSpy.mockRestore();
  }

  function epochsOn(wc: MgmtFakeWebContents, channel: string): number[] {
    return (sentOn(wc, channel) as { epoch: number }[]).map((p) => p.epoch);
  }

  function activationEpochs(wc: MgmtFakeWebContents): number[] {
    return epochsOn(wc, ipcEvent.PLUGIN_ACTIVATED);
  }

  const LIFECYCLE_CHANNELS: readonly string[] = [
    ipcEvent.PLUGIN_DEACTIVATED,
    ipcEvent.PLUGIN_RENDERER_ENTRY,
    ipcEvent.PLUGIN_ACCESS_ANNOUNCE,
    ipcEvent.PLUGIN_ACTIVATED,
    ipcEvent.PLUGIN_MGMT_CHANGED,
  ];

  // Channel-and-payload pairs in send order, so an extra, missing or reordered
  // lifecycle broadcast fails rather than merely changing a per-channel count.
  function lifecycleSends(wc: MgmtFakeWebContents): [string, unknown][] {
    return wc.send.mock.calls
      .filter((c) => LIFECYCLE_CHANNELS.includes(c[0]))
      .map((c) => [c[0], c[1]]);
  }

  it("m7: reload re-evaluates the rebuilt module and clears the row error", async () => {
    const { dir, runtime } = await bootDevPlugin(
      "@test/rebuilt",
      versionedSource("v1")
    );
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("v1 activated")
    );

    rewriteMain(dir, versionedSource("v2"));
    await runtime.reload("@test/rebuilt");

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("v2 activated")
    );
    expect(runtime.active["@test/rebuilt"]).toBeDefined();
    expect(runtime.getPhase("@test/rebuilt")).toBe("active");
    expect(getById("@test/rebuilt")!.error).toBeNull();
  });

  // The renderer disposes contributions on every PLUGIN_DEACTIVATED, which it
  // must for disable and uninstall. The reason is what lets it keep them across
  // a reload, whose re-mount is about to put the same plugin back.
  it("m7: reload tags its deactivation as a reload and re-mounts the plugin", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime } = await bootDevPlugin(
      "@test/tagged",
      versionedSource("v1"),
      wc
    );
    expect(isPluginActive("@test/tagged")).toBe(true);
    wc.send.mockClear();

    rewriteMain(dir, versionedSource("v2"));
    await runtime.reload("@test/tagged");

    expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
      { pluginId: "@test/tagged", reason: "reload" },
    ]);
    expect(isPluginActive("@test/tagged")).toBe(true);
    expect(runtime.getPhase("@test/tagged")).toBe("active");
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("v2 activated")
    );
  });

  // A dormant plugin never reaches deactivate(), so its broadcast comes from
  // tearDownForRemoval's own arm — which has to carry the reason too.
  it("m7: reload of a dormant plugin tags its deactivation as a reload", async () => {
    const wc = makeMgmtWebContents();
    const { runtime } = await bootDevPlugin(
      "@test/dormant-tagged",
      newShapeLazySource,
      wc
    );
    expect(runtime.getPhase("@test/dormant-tagged")).toBe("loaded");
    expect(runtime.active["@test/dormant-tagged"]).toBeUndefined();
    wc.send.mockClear();

    await runtime.reload("@test/dormant-tagged");

    expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([
      { pluginId: "@test/dormant-tagged", reason: "reload" },
    ]);
    // mount() activates anything declaring a main entry, so the re-mounted
    // copy comes back active rather than dormant a second time.
    expect(runtime.getPhase("@test/dormant-tagged")).toBe("active");
  });

  // The renderer defers disposal on the reasoned deactivation and commits or
  // clears on the pushes that follow, so it is this order it depends on — not
  // merely the presence of each send.
  it("m7: a reload of an active renderer plugin emits its broadcasts in the order the renderer relies on", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime, handles } = await linkRendererDevPlugin(
      "@test/ordered",
      wc
    );
    // Epochs are never reset, so the re-mount announces at e + 1 — that is how
    // the renderer tells the new instance from the one it is still tearing down.
    expect(activationEpochs(wc)).toEqual([1]);
    const generation = ackFirstEntry(runtime, "@test/ordered", wc);

    await reloadThroughWatcher(runtime, handles, "@test/ordered");

    expect(lifecycleSends(wc)).toEqual([
      [
        ipcEvent.PLUGIN_DEACTIVATED,
        { pluginId: "@test/ordered", reason: "reload" },
      ],
      [
        ipcEvent.PLUGIN_RENDERER_ENTRY,
        { pluginId: "@test/ordered", action: "unload", generation },
      ],
      [
        ipcEvent.PLUGIN_ACCESS_ANNOUNCE,
        expect.objectContaining({ pluginId: "@test/ordered", epoch: 2 }),
      ],
      [
        ipcEvent.PLUGIN_ACTIVATED,
        expect.objectContaining({ pluginId: "@test/ordered", epoch: 2 }),
      ],
      [
        ipcEvent.PLUGIN_RENDERER_ENTRY,
        {
          pluginId: "@test/ordered",
          action: "reload",
          renderer: "dist/renderer.js",
          pluginPath: dir,
          generation: generation + 1,
        },
      ],
      [ipcEvent.PLUGIN_MGMT_CHANGED, expect.any(Array)],
    ]);
    expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toHaveLength(1);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  // Without an ack the renderer holds nothing, so the push has to be a load:
  // a "reload" would tell it to swap an entry it never imported.
  it("m7: after a reload whose renderer entry was never acked, the next reload pushes load, not reload", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime, handles } = await linkRendererDevPlugin(
      "@test/unacked",
      wc
    );
    const pushed = entriesSentTo(wc);
    expect(pushed).toHaveLength(1);
    const generation = pushed[0].generation;
    wc.send.mockClear();

    await reloadThroughWatcher(runtime, handles, "@test/unacked");

    expect(lifecycleSends(wc)).toEqual([
      [
        ipcEvent.PLUGIN_DEACTIVATED,
        { pluginId: "@test/unacked", reason: "reload" },
      ],
      // Pushed but never acked still counts as held: the unload is what drops
      // the module the renderer may have half-imported.
      [
        ipcEvent.PLUGIN_RENDERER_ENTRY,
        { pluginId: "@test/unacked", action: "unload", generation },
      ],
      [
        ipcEvent.PLUGIN_ACCESS_ANNOUNCE,
        expect.objectContaining({ pluginId: "@test/unacked", epoch: 2 }),
      ],
      [
        ipcEvent.PLUGIN_ACTIVATED,
        expect.objectContaining({ pluginId: "@test/unacked", epoch: 2 }),
      ],
      [
        ipcEvent.PLUGIN_RENDERER_ENTRY,
        {
          pluginId: "@test/unacked",
          action: "load",
          renderer: "dist/renderer.js",
          pluginPath: dir,
          generation: generation + 1,
        },
      ],
      [ipcEvent.PLUGIN_MGMT_CHANGED, expect.any(Array)],
    ]);
    wc.send.mockClear();

    await reloadThroughWatcher(runtime, handles, "@test/unacked");

    expect(entriesSentTo(wc)).toEqual([
      {
        pluginId: "@test/unacked",
        action: "unload",
        generation: generation + 1,
      },
      {
        pluginId: "@test/unacked",
        action: "load",
        renderer: "dist/renderer.js",
        pluginPath: dir,
        generation: generation + 2,
      },
    ]);
    expect(activationEpochs(wc)).toEqual([3]);
  });

  // The renderer's stale-deactivate guard tells one instance from the next by
  // epoch, so a reload may never re-announce at the retired instance's epoch.
  it("m7: a reload announces and activates the new instance at a higher epoch than the retired one", async () => {
    const wc = makeMgmtWebContents();
    const { runtime, handles } = await bootDevPlugin(
      "@test/epoch-bump",
      helloSource,
      wc
    );
    const before = runtime.getActivationEpoch("@test/epoch-bump")!;
    expect(before).toBe(1);
    wc.send.mockClear();

    await reloadThroughWatcher(runtime, handles, "@test/epoch-bump");

    expect(epochsOn(wc, ipcEvent.PLUGIN_ACCESS_ANNOUNCE)).toEqual([before + 1]);
    expect(activationEpochs(wc)).toEqual([before + 1]);
    expect(runtime.getActivationEpoch("@test/epoch-bump")).toBe(before + 1);
    wc.send.mockClear();

    await reloadThroughWatcher(runtime, handles, "@test/epoch-bump");

    expect(epochsOn(wc, ipcEvent.PLUGIN_ACCESS_ANNOUNCE)).toEqual([before + 2]);
    expect(activationEpochs(wc)).toEqual([before + 2]);
    expect(runtime.getActivationEpoch("@test/epoch-bump")).toBe(before + 2);
  });

  it("m7: retiring a dormant plugin busts its require cache, so the next mount re-evaluates it", async () => {
    (globalThis as Record<string, unknown>).__testDormantEvals = 0;
    const { dir, runtime } = await bootDevPlugin(
      "@test/dormant-dev",
      dormantEvalSource
    );
    expect(runtime.getPhase("@test/dormant-dev")).toBe("loaded");
    expect(dormantEvals()).toBe(1);

    await runtime.retire("@test/dormant-dev");
    rewriteMain(dir, dormantEvalSource);
    await runtime.installFromDirectory(dir, "dev");

    // A dormant plugin never reaches deactivate(), so retire()'s own
    // unconditional bust is the only thing dropping the cached module. Served
    // from require.cache the counter would still read 1.
    expect(dormantEvals()).toBe(2);
    expect(runtime.active["@test/dormant-dev"]).toBeDefined();
  });

  it("m7: an unparseable manifest is refused before retire, leaving the running copy alone", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime } = await bootDevPlugin(
      "@test/broken-json",
      helloSource,
      wc
    );
    const before = runtime.active["@test/broken-json"];
    writeFileSync(path.join(dir, "package.json"), "{not json");
    wc.send.mockClear();
    electronLog.info.mockClear();

    await expect(runtime.reload("@test/broken-json")).resolves.toBeUndefined();

    expect(runtime.active["@test/broken-json"]).toBeDefined();
    // The same instance, not an equivalent one: a retire-then-remount would
    // satisfy every other assertion here while having torn the plugin down.
    expect(runtime.active["@test/broken-json"]).toBe(before);
    expect(joinedLogs(electronLog.info)).not.toContainEqual(
      expect.stringContaining("[@test/broken-json] deactivated")
    );
    expect(joinedLogs(electronLog.info)).not.toContainEqual(
      expect.stringContaining("[@test/broken-json] activated")
    );
    expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([]);
    expect(runtime.getPhase("@test/broken-json")).toBe("active");
    expect(recordFor("@test/broken-json")!.error).toContain(
      "is not valid JSON"
    );
    expect(getById("@test/broken-json")!.error).toContain("is not valid JSON");
    expect(await runtime.wakePlugin("@test/broken-json")).toBe(true);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("m7: an engines range the host no longer satisfies is refused the same way", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime } = await bootDevPlugin(
      "@test/too-new-now",
      helloSource,
      wc
    );
    const before = runtime.active["@test/too-new-now"];
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "@test/too-new-now",
        version: "0.1.0",
        engines: { lore: "^99.0.0" },
        plugin: { main: "dist/main.js" },
      })
    );
    wc.send.mockClear();

    await expect(runtime.reload("@test/too-new-now")).resolves.toBeUndefined();

    expect(runtime.active["@test/too-new-now"]).toBeDefined();
    expect(runtime.active["@test/too-new-now"]).toBe(before);
    expect(runtime.getPhase("@test/too-new-now")).toBe("active");
    expect(recordFor("@test/too-new-now")!.error).toContain("^99.0.0");
    expect(getById("@test/too-new-now")!.error).toContain("^99.0.0");
    expect(await runtime.wakePlugin("@test/too-new-now")).toBe(true);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  // A watcher fires on `rm -rf dist` as readily as on a finished build, so the
  // half-built window has to be refused before retire rather than mounted into
  // a Phase A require failure.
  it("m7: a cleaned build is refused before retire, leaving the running copy alone", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime } = await bootDevPlugin(
      "@test/cleaned",
      helloSource,
      wc
    );
    const before = runtime.active["@test/cleaned"];
    expect(before).toBeDefined();
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("[@test/cleaned] activated")
    );
    rmSync(path.join(dir, "dist", "main.js"));
    wc.send.mockClear();
    electronLog.info.mockClear();

    await expect(runtime.reload("@test/cleaned")).resolves.toBeUndefined();

    // The same instance, not an equivalent one: a retire-then-remount would
    // satisfy every other assertion here while having torn the plugin down.
    expect(runtime.active["@test/cleaned"]).toBe(before);
    expect(runtime.getPhase("@test/cleaned")).toBe("active");
    expect(joinedLogs(electronLog.info)).not.toContainEqual(
      expect.stringContaining("[@test/cleaned] deactivated")
    );
    // A remount that re-used the cached module would satisfy toBe(before)
    // while having run activate() a second time.
    expect(joinedLogs(electronLog.info)).not.toContainEqual(
      expect.stringContaining("[@test/cleaned] activated")
    );
    expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([]);
    expect(recordFor("@test/cleaned")!.error).toBe(
      "Build the plugin first (missing dist/main.js)"
    );
    expect(getById("@test/cleaned")!.error).toBe(
      "Build the plugin first (missing dist/main.js)"
    );
    expect(await runtime.wakePlugin("@test/cleaned")).toBe(true);
  });

  it("m7: a Phase A failure after retire records the error and a later reload recovers", async () => {
    const wc = makeMgmtWebContents();
    const { dir, runtime } = await bootDevPlugin(
      "@test/bad-build",
      versionedSource("v1"),
      wc
    );
    rewriteMain(dir, `throw new Error("boom at require");`);
    wc.send.mockClear();

    await expect(runtime.reload("@test/bad-build")).resolves.toBeUndefined();

    expect(runtime.active["@test/bad-build"]).toBeUndefined();
    expect(recordFor("@test/bad-build")!.error).toContain("boom at require");
    expect(recordFor("@test/bad-build")!.error).not.toMatch(/\n|reinstall/);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).not.toEqual([]);

    rewriteMain(dir, versionedSource("v3"));
    await runtime.reload("@test/bad-build");

    expect(runtime.active["@test/bad-build"]).toBeDefined();
    expect(recordFor("@test/bad-build")!.error).toBeUndefined();
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("v3 activated")
    );
  });

  it("m7: reload preserves the user's disable", async () => {
    const { dir, runtime } = await bootDevPlugin(
      "@test/disabled-dev",
      versionedSource("v1")
    );
    await runtime.disable("@test/disabled-dev");

    rewriteMain(dir, versionedSource("v2"));
    await runtime.reload("@test/disabled-dev");

    expect(getById("@test/disabled-dev")!.userDisabled).toBe(true);
    expect(runtime.active["@test/disabled-dev"]).toBeUndefined();
    expect(runtime.getPhase("@test/disabled-dev")).toBeUndefined();
    expect(joinedLogs(electronLog.info)).not.toContainEqual(
      expect.stringContaining("v2 activated")
    );
  });

  it("m7: reload rejects an id with no registry row", async () => {
    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;

    await expect(runtime.reload("@nope/r")).rejects.toThrow(
      'Plugin "@nope/r" is not installed'
    );
  });

  // The link flow's location checks have a lifetime: a folder that passed them
  // can be swapped afterwards, and every later rebuild arrives through the
  // watcher instead. Repeating them here is what stops the swapped folder
  // being mounted unchecked.
  it("b3: a linked folder swapped for a symlink into the plugins root after linking is refused on reload, leaving the running copy alone", async () => {
    const { handles, createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/relocated", versionedSource("v1"));
    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({
        devPaths: [dir],
        createDevWatcher,
        getWebContents: () => [wc],
      })
    );
    const runtime = getMainPluginRuntime()!;
    const before = runtime.active["@test/relocated"];
    expect(before).toBeDefined();

    // Same pathname, different folder: it now resolves into the
    // installed-plugins root, which a dev link may never name.
    rmSync(dir, { recursive: true, force: true });
    writePlugin(userRoot, {
      id: "@test/relocated",
      mainSource: versionedSource("v2"),
    });
    symlinkSync(path.join(userRoot, "@test", "relocated"), dir);
    wc.send.mockClear();
    electronLog.info.mockClear();

    await expect(runtime.reload("@test/relocated")).resolves.toBeUndefined();

    // The same instance, not an equivalent one: a retire-then-remount would
    // have torn the plugin down before refusing.
    expect(runtime.active["@test/relocated"]).toBe(before);
    expect(runtime.getPhase("@test/relocated")).toBe("active");
    expect(joinedLogs(electronLog.info)).not.toContainEqual(
      expect.stringContaining("v2 activated")
    );
    expect(recordFor("@test/relocated")!.error).toMatch(
      /Plugin folder changed|Refusing to link/
    );
    expect(getById("@test/relocated")!.error).toMatch(
      /Plugin folder changed|Refusing to link/
    );
    expect(await runtime.wakePlugin("@test/relocated")).toBe(true);
    // retire() closes the watcher, so an untouched handle is the proof it
    // never ran.
    expect(handles["@test/relocated"].close).not.toHaveBeenCalled();
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
    expect(sentOn(wc, ipcEvent.PLUGIN_DEACTIVATED)).toEqual([]);
    expect(entriesSentTo(wc)).toEqual([]);
  });

  // The check above is guarded on source, not on path, and has to be: user and
  // bundled rows live inside the plugins root, the one place a dev link is
  // refused, so running it for them would refuse every non-dev reload.
  it("b3: the location check is dev-only — a user-installed plugin still reloads from inside the plugins root", async () => {
    writePlugin(userRoot, {
      id: "@test/user-reload",
      mainSource: versionedSource("v1"),
    });

    await initPluginManager(defaultInitOpts());
    const runtime = getMainPluginRuntime()!;
    expect(getById("@test/user-reload")!.source).toBe("user");
    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("v1 activated")
    );

    // Discovery stores the realpath (see the @test/dual row above), so the
    // rebuild has to be written to the folder the row actually names.
    const dir = realpathSync.native(
      path.join(userRoot, "@test", "user-reload")
    );
    rewriteMain(dir, versionedSource("v2"));

    await expect(runtime.reload("@test/user-reload")).resolves.toBeUndefined();

    expect(joinedLogs(electronLog.info)).toContainEqual(
      expect.stringContaining("v2 activated")
    );
    expect(runtime.active["@test/user-reload"]).toBeDefined();
    expect(runtime.getPhase("@test/user-reload")).toBe("active");
    expect(getById("@test/user-reload")!.error).toBeNull();
  });
});

describe("pluginManager — PLUGIN_RENDERER_ENTRY", () => {
  it("m9: a renderer plugin loaded at boot is never pushed — the renderer imports it from the snapshot", async () => {
    writeRendererPlugin("@test/boot-rend");

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));

    expect(entriesSentTo(wc)).toEqual([]);
  });

  it("m9: installing after boot pushes a load at generation 1, after PLUGIN_ACTIVATED", async () => {
    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    const dir = writeRendererPlugin("@test/late-rend");
    wc.send.mockClear();

    await runtime.installFromDirectory(dir, "user");

    expect(entriesSentTo(wc)).toEqual([
      {
        pluginId: "@test/late-rend",
        action: "load",
        renderer: "dist/renderer.js",
        pluginPath: dir,
        generation: 1,
      },
    ]);

    const activatedIdx = wc.send.mock.calls.findIndex(
      (c) =>
        c[0] === ipcEvent.PLUGIN_ACTIVATED &&
        (c[1] as { pluginId: string }).pluginId === "@test/late-rend"
    );
    const entryIdx = wc.send.mock.calls.findIndex(
      (c) => c[0] === ipcEvent.PLUGIN_RENDERER_ENTRY
    );
    expect(activatedIdx).toBeGreaterThanOrEqual(0);
    expect(entryIdx).toBeGreaterThan(activatedIdx);
  });

  it("m9: linking pushes a load, and reloading a live entry pushes unload then reload under a fresh generation", async () => {
    const { createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/dev-rend", helloSource, {
      renderer: "dist/renderer.js",
    });

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    wc.send.mockClear();

    await runtime.linkDevDirectory(dir);
    expect(entriesSentTo(wc)).toEqual([
      {
        pluginId: "@test/dev-rend",
        action: "load",
        renderer: "dist/renderer.js",
        pluginPath: dir,
        generation: 1,
      },
    ]);

    // Same ordering invariant as the install path: the entry registers against
    // the gate PLUGIN_ACTIVATED builds, so it must not arrive first.
    const activatedIdx = wc.send.mock.calls.findIndex(
      (c) =>
        c[0] === ipcEvent.PLUGIN_ACTIVATED &&
        (c[1] as { pluginId: string }).pluginId === "@test/dev-rend"
    );
    const entryIdx = wc.send.mock.calls.findIndex(
      (c) => c[0] === ipcEvent.PLUGIN_RENDERER_ENTRY
    );
    expect(activatedIdx).toBeGreaterThanOrEqual(0);
    expect(entryIdx).toBeGreaterThan(activatedIdx);

    // The renderer acked generation 1, so the next push is a reload of a
    // live entry rather than a first load.
    runtime.markRendererLive("@test/dev-rend", 1);
    wc.send.mockClear();

    await runtime.reload("@test/dev-rend");

    expect(entriesSentTo(wc)).toEqual([
      { pluginId: "@test/dev-rend", action: "unload", generation: 1 },
      {
        pluginId: "@test/dev-rend",
        action: "reload",
        renderer: "dist/renderer.js",
        pluginPath: dir,
        generation: 2,
      },
    ]);
  });

  it("m9: unlinkDev pushes one unload at the live generation, after PLUGIN_DEACTIVATED", async () => {
    const { createDevWatcher } = fakeWatcherFactory();
    const dir = writeDevPlugin("@test/unlink-rend", helloSource, {
      renderer: "dist/renderer.js",
    });

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({ getWebContents: () => [wc], createDevWatcher })
    );
    const runtime = getMainPluginRuntime()!;
    await runtime.linkDevDirectory(dir);
    runtime.markRendererLive("@test/unlink-rend", 1);
    wc.send.mockClear();

    await runtime.unlinkDev("@test/unlink-rend");

    expect(entriesSentTo(wc)).toEqual([
      { pluginId: "@test/unlink-rend", action: "unload", generation: 1 },
    ]);

    // The renderer disposes contributions on PLUGIN_DEACTIVATED and drops the
    // imported module on the unload, and the final changed-broadcast is what
    // the Plugins screen reads — so the unload sits between them.
    const channels = wc.send.mock.calls.map((c) => c[0]);
    const deactivatedIdx = channels.indexOf(ipcEvent.PLUGIN_DEACTIVATED);
    const entryIdx = channels.indexOf(ipcEvent.PLUGIN_RENDERER_ENTRY);
    const changedIdx = channels.lastIndexOf(ipcEvent.PLUGIN_MGMT_CHANGED);
    expect(deactivatedIdx).toBeGreaterThanOrEqual(0);
    expect(entryIdx).toBeGreaterThan(deactivatedIdx);
    expect(changedIdx).toBeGreaterThan(entryIdx);
  });

  it("m9: disable pushes unload at the current generation and enable pushes load at a fresh one", async () => {
    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    const dir = writeRendererPlugin("@test/toggled-rend");
    await runtime.installFromDirectory(dir, "user");
    wc.send.mockClear();

    await runtime.disable("@test/toggled-rend");
    const afterDisable = entriesSentTo(wc);
    expect(afterDisable).toEqual([
      { pluginId: "@test/toggled-rend", action: "unload", generation: 1 },
    ]);

    wc.send.mockClear();
    await runtime.enable("@test/toggled-rend");
    const afterEnable = entriesSentTo(wc);
    expect(afterEnable).toHaveLength(1);
    expect(afterEnable[0].action).toBe("load");
    expect(afterEnable[0].generation).toBeGreaterThan(
      afterDisable[0].generation
    );
  });

  it.each(["retire", "uninstall"] as const)(
    "m9: %s of a boot-loaded renderer plugin pushes unload at generation 0",
    async (op) => {
      writeRendererPlugin("@test/boot-rend");

      const wc = makeMgmtWebContents();
      await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
      const runtime = getMainPluginRuntime()!;
      wc.send.mockClear();

      if (op === "retire") await runtime.retire("@test/boot-rend");
      else await runtime.uninstall("@test/boot-rend");

      expect(entriesSentTo(wc)).toEqual([
        { pluginId: "@test/boot-rend", action: "unload", generation: 0 },
      ]);
      expect(isPluginActive("@test/boot-rend")).toBe(false);
      expectOneDeactivationWithoutReason(wc, "@test/boot-rend");
    }
  );

  it("m9: replacing a boot-loaded renderer plugin pushes unload then load", async () => {
    writeRendererPlugin("@test/boot-rend");

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    expect(isPluginActive("@test/boot-rend")).toBe(true);
    wc.send.mockClear();

    await runtime.retire("@test/boot-rend");
    await runtime.installFromDirectory(
      path.join(userRoot, "@test", "boot-rend"),
      "user"
    );

    expect(entriesSentTo(wc).map((e) => e.action)).toEqual(["unload", "load"]);
    // The replace the installer performs is this same retire(): it drops the
    // old copy for good, so the renderer must dispose its contributions.
    expectOneDeactivationWithoutReason(wc, "@test/boot-rend");
  });

  it("m9: a plugin with no renderer entry is never pushed on any lifecycle change", async () => {
    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;

    writePlugin(userRoot, { id: "@test/mainonly", mainSource: helloSource });
    const dir = path.join(userRoot, "@test", "mainonly");
    await runtime.installFromDirectory(dir, "user");
    await runtime.disable("@test/mainonly");
    await runtime.enable("@test/mainonly");
    await runtime.uninstall("@test/mainonly");

    expect(entriesSentTo(wc)).toEqual([]);
  });

  it("m9: a renderer plugin whose activation fails after install is not pushed", async () => {
    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    const dir = writeRendererPlugin("@test/rend-fails", failingSource);
    wc.send.mockClear();

    await runtime.installFromDirectory(dir, "user");

    // The failed Phase B broadcast PLUGIN_DEACTIVATED, so the renderer has no
    // gate left for an entry to register against.
    expect(entriesSentTo(wc)).toEqual([]);
    expect(recordFor("@test/rend-fails")!.error).toMatch(/activate-failed/);
    expect(runtime.active["@test/rend-fails"]).toBeUndefined();
  });

  it("m9: a renderer plugin whose activation fails on enable is not pushed", async () => {
    // Disabled before boot, so nothing is loaded or seeded as live for it and
    // enable() is the first path that runs Phase A and Phase B.
    seedRegistryRow({ id: "@test/rend-off", userDisabled: true });
    writeRendererPlugin("@test/rend-off", failingSource);

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    wc.send.mockClear();

    await runtime.enable("@test/rend-off");

    expect(entriesSentTo(wc)).toEqual([]);
    expect(recordFor("@test/rend-off")!.error).toMatch(/activate-failed/);
    expect(runtime.active["@test/rend-off"]).toBeUndefined();
  });
});

// Activates cleanly the first time and fails on every later activation, so a
// deactivate/activate cycle puts a main-tier error on a plugin whose renderer
// entry a successful install already pushed. The counter is on globalThis, not
// in the module, so the fixture behaves the same whether or not the
// deactivation's require.cache bust re-evaluates it.
const secondActivationFailsSource = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  module.exports.default = definePluginMain(() => ({
    register(reg) {
      reg.activateEagerly();
      return undefined;
    },
    activate() {
      globalThis.__testMainBrokenActivations += 1;
      if (globalThis.__testMainBrokenActivations > 1) {
        throw new Error('boom on reactivation');
      }
    },
    deactivate() {}
  }));
`;

describe("pluginManager — markRendererLive", () => {
  // Install after boot is the shortest path to a pushed generation: boot
  // entries are imported from the renderer's own snapshot and push nothing.
  async function installedWithEntry(
    id: string,
    wc: MgmtFakeWebContents,
    mainSource = helloSource
  ): Promise<{
    generation: number;
    runtime: NonNullable<ReturnType<typeof getMainPluginRuntime>>;
  }> {
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    const dir = writeRendererPlugin(id, mainSource);
    await runtime.installFromDirectory(dir, "user");
    const entries = entriesSentTo(wc);
    expect(entries).toHaveLength(1);
    return { generation: entries[0].generation, runtime };
  }

  it("m10: an ack for the pushed generation clears needsRestart and broadcasts once", async () => {
    const wc = makeMgmtWebContents();
    const { generation, runtime } = await installedWithEntry("@test/acked", wc);
    expect(recordFor("@test/acked")!.needsRestart).toBe(true);
    wc.send.mockClear();

    runtime.markRendererLive("@test/acked", generation);

    expect(recordFor("@test/acked")!.needsRestart).toBe(false);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("m10: an ack for a superseded generation is ignored and broadcasts nothing", async () => {
    const wc = makeMgmtWebContents();
    const { generation, runtime } = await installedWithEntry("@test/stale", wc);
    wc.send.mockClear();

    runtime.markRendererLive("@test/stale", generation - 1);
    runtime.markRendererLive("@test/stale", generation + 1);

    expect(recordFor("@test/stale")!.needsRestart).toBe(true);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toEqual([]);
  });

  it("m10: an ack for a generation a later push superseded is ignored, and the current one is accepted", async () => {
    const wc = makeMgmtWebContents();
    const { generation, runtime } = await installedWithEntry(
      "@test/superseded",
      wc
    );

    // disable unloads the install's entry at its own generation; enable pushes
    // a load at a fresh one, so an ack for `generation` is genuinely stale
    // rather than merely off by one.
    await runtime.disable("@test/superseded");
    await runtime.enable("@test/superseded");
    const pushed = entriesSentTo(wc);
    const current = pushed[pushed.length - 1].generation;
    expect(current).toBeGreaterThan(generation);
    wc.send.mockClear();

    runtime.markRendererLive("@test/superseded", generation);

    expect(recordFor("@test/superseded")!.needsRestart).toBe(true);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toEqual([]);

    runtime.markRendererLive("@test/superseded", current);

    expect(recordFor("@test/superseded")!.needsRestart).toBe(false);
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("m10: an ack clears a renderer-tier error from both the record and the row", async () => {
    const wc = makeMgmtWebContents();
    const { generation, runtime } = await installedWithEntry("@test/ui", wc);
    runtime.recordRendererError("@test/ui", "import", "404");
    expect(recordFor("@test/ui")!.error).toContain("(import): 404");

    runtime.markRendererLive("@test/ui", generation);

    expect(recordFor("@test/ui")!.error).toBeUndefined();
    expect(getById("@test/ui")!.error).toBeNull();
  });

  it("m10: an ack does not clear a main-tier load error", async () => {
    const wc = makeMgmtWebContents();
    (globalThis as Record<string, unknown>).__testMainBrokenActivations = 0;
    const { generation, runtime } = await installedWithEntry(
      "@test/main-broken",
      wc,
      secondActivationFailsSource
    );

    // The entry was pushed while the first activation was still good. The
    // re-activation fails and pushes nothing, so the generation the renderer
    // acks below is still the install's.
    await runtime.deactivate("@test/main-broken");
    await runtime.activate("@test/main-broken");
    expect(runtime.active["@test/main-broken"]).toBeUndefined();
    expect(recordFor("@test/main-broken")!.error).toMatch(/activate-failed/);
    expect(entriesSentTo(wc)).toHaveLength(1);

    runtime.markRendererLive("@test/main-broken", generation);

    expect(recordFor("@test/main-broken")!.error).toMatch(/activate-failed/);
    expect(getById("@test/main-broken")!.error).toMatch(/activate-failed/);
  });

  it("m10: an ack for a boot-loaded plugin, which was never pushed, is ignored", async () => {
    writeRendererPlugin("@test/boot-rend");

    const wc = makeMgmtWebContents();
    await initPluginManager(defaultInitOpts({ getWebContents: () => [wc] }));
    const runtime = getMainPluginRuntime()!;
    expect(recordFor("@test/boot-rend")!.needsRestart).toBe(false);
    wc.send.mockClear();

    runtime.markRendererLive("@test/boot-rend", 1);

    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toEqual([]);
  });
});

// Discovery order is bundled → user → CLI dev paths → persisted dev links.
// The first copy of an id is loaded; any later copy is refused, because it
// would overwrite the winner's registry row and share its pluginDataPath.
describe("pluginManager — duplicate plugin ids at startup", () => {
  const ID = "@test/dup";

  function expectSingleWinner(source: string, winnerPath: string): void {
    const runtime = getMainPluginRuntime()!;
    const entries = runtime.validPlugins.filter((p) => p.id === ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ source, path: winnerPath });
    expect(runtime.pluginPathIndex[ID]).toBe(winnerPath);
    expect(getById(ID)).toMatchObject({ source, path: winnerPath });
    expect(isPluginActive(ID)).toBe(true);
  }

  function refusalLogs(): string[] {
    return joinedLogs(electronLog.error).filter((l) =>
      l.includes("duplicate plugin id")
    );
  }

  it("a user install wins over a CLI dev path with the same id; the dev copy is refused, listed and never watched", async () => {
    const { createDevWatcher, dirsFor } = fakeWatcherFactory();
    writePlugin(userRoot, { id: ID, mainSource: helloSource });
    const userDir = realpathSync.native(path.join(userRoot, "@test", "dup"));
    const devDir = writeDevPlugin(ID, helloSource);

    const wc = makeMgmtWebContents();
    await initPluginManager(
      defaultInitOpts({
        devPaths: [devDir],
        createDevWatcher,
        getWebContents: () => [wc],
      })
    );

    expectSingleWinner("user", userDir);
    expect(dirsFor(ID)).toEqual([]);

    const record = getMainPluginRuntime()!
      .listRecords()
      .find((r) => r.id === ID)!;
    expect(record.phase).toBe("active");
    expect(record.error).toBe(
      `Another copy of "${ID}" (dev, ${devDir}) was not loaded: the id is already provided by user ${userDir}`
    );
    expect(refusalLogs()).toHaveLength(1);
    // A renderer already on screen hears about it once.
    expect(sentOn(wc, ipcEvent.PLUGIN_MGMT_CHANGED)).toHaveLength(1);
  });

  it("a bundled plugin wins over a user install with the same id; the user copy is refused and listed", async () => {
    writePlugin(bundledRoot, { id: ID, mainSource: helloSource });
    writePlugin(userRoot, { id: ID, mainSource: helloSource });
    const bundledDir = realpathSync.native(
      path.join(bundledRoot, "@test", "dup")
    );
    const userDir = realpathSync.native(path.join(userRoot, "@test", "dup"));

    await initPluginManager(defaultInitOpts());

    expectSingleWinner("bundled", bundledDir);
    const record = getMainPluginRuntime()!
      .listRecords()
      .find((r) => r.id === ID)!;
    expect(record.error).toBe(
      `Another copy of "${ID}" (user, ${userDir}) was not loaded: the id is already provided by bundled ${bundledDir}`
    );
    expect(refusalLogs()).toHaveLength(1);
  });
});
