// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  PluginManifest,
  PluginSource,
} from "@lore-vcs/desktop-plugins-sdk";

vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: fns, ...fns };
});

const {
  loadAndRegisterPlugin,
  activatePlugin,
  installSdkResolver,
  deactivatePluginBackend,
  DEACTIVATE_TIMEOUT_MS,
} = await import("../pluginLoader");
const { createBridge } = await import("../bridge");
const { createEventDispatcher } = await import("../eventDispatcher");
const { createMainDataMirror } = await import("../mainDataMirror");
const { createPluginDataRegistry } = await import("../pluginDataRegistry");
const { makeGate, parseAccess } = await import("@shared/plugins/accessGate");
const electronLog = (await import("electron-log")).default as unknown as {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
};

let tmpRoot: string;
// Stands in for <userData>/plugin-data. Injected into every activation so
// the loader never needs Electron's `app` to place a data directory.
let dataRoot: string;

function makeTmp(): string {
  return path.join(
    os.tmpdir(),
    `urc-loader-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function writePlugin(
  dir: string,
  opts: { id: string; mainSource: string }
): { pluginPath: string; manifest: PluginManifest } {
  const pluginDir = path.join(dir, ...opts.id.split("/"));
  mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
  writeFileSync(
    path.join(pluginDir, "package.json"),
    JSON.stringify({
      name: opts.id,
      version: "0.1.0",
      engines: { lore: "^1.0.0" },
      plugin: { main: "dist/main.js" },
    })
  );
  writeFileSync(path.join(pluginDir, "dist", "main.js"), opts.mainSource);
  return {
    pluginPath: pluginDir,
    manifest: {
      id: opts.id,
      version: "0.1.0",
      main: "dist/main.js",
      access: [],
      enginesLore: "^1.0.0",
      trust: "unsigned",
    },
  };
}

beforeEach(() => {
  tmpRoot = makeTmp();
  dataRoot = path.join(tmpRoot, "plugin-data");
  mkdirSync(tmpRoot, { recursive: true });
  installSdkResolver();
  electronLog.info.mockClear();
  electronLog.warn.mockClear();
  electronLog.error.mockClear();
  electronLog.debug.mockClear();
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  vi.clearAllMocks();
});

// Plugin sources using definePluginMain — the only supported entry shape.
const pluginSourceA = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  module.exports.default = definePluginMain(() => ({
    register(reg) { reg.activateEagerly(); return undefined; },
    activate(ctx) {
      ctx.log.info('plugin-a activated');
    },
    deactivate() {}
  }));
`;

const pluginSourceB = `
  const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
  module.exports.default = definePluginMain(() => ({
    register(reg) { reg.activateEagerly(); return undefined; },
    activate(ctx) {
      ctx.log.info('plugin-b activated');
    },
    deactivate() {}
  }));
`;

describe("bridge isolation across Phase A loads", () => {
  it("loading plugin B in Phase A does not clobber plugin A's bridge", () => {
    const dispatcher = createEventDispatcher();
    const gateA = makeGate(
      { pluginId: "@test/plugin-a", grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const gateB = makeGate(
      { pluginId: "@test/plugin-b", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    const fixtureA = writePlugin(tmpRoot, {
      id: "@test/plugin-a",
      mainSource: pluginSourceA,
    });
    const fixtureB = writePlugin(tmpRoot, {
      id: "@test/plugin-b",
      mainSource: pluginSourceB,
    });

    // Phase A: load both plugins sequentially
    const regA = loadAndRegisterPlugin({
      manifest: fixtureA.manifest,
      pluginPath: fixtureA.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gateA,
    });
    expect(regA.ok).toBe(true);

    const regB = loadAndRegisterPlugin({
      manifest: fixtureB.manifest,
      pluginPath: fixtureB.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gateB,
    });
    expect(regB.ok).toBe(true);

    if (!regA.ok || !regB.ok) return;

    // Each bridge is sealed to its own plugin ID at construction.
    regA.plugin.bridge.log("info", ["from-a"]);
    regB.plugin.bridge.log("info", ["from-b"]);

    const infoCalls = electronLog.info.mock.calls;
    const fromA = infoCalls.find((c: unknown[]) => c[1] === "from-a");
    const fromB = infoCalls.find((c: unknown[]) => c[1] === "from-b");
    expect(fromA).toBeDefined();
    expect(fromA![0]).toBe("[@test/plugin-a]");
    expect(fromB).toBeDefined();
    expect(fromB![0]).toBe("[@test/plugin-b]");
  });

  it("Phase A then Phase B produces a working LoadedPlugin", async () => {
    const dispatcher = createEventDispatcher();
    const gate = makeGate(
      { pluginId: "@test/hello", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    const fixture = writePlugin(tmpRoot, {
      id: "@test/hello",
      mainSource: pluginSourceA,
    });

    const regResult = loadAndRegisterPlugin({
      manifest: fixture.manifest,
      pluginPath: fixture.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gate,
    });
    expect(regResult.ok).toBe(true);
    if (!regResult.ok) return;

    expect(regResult.plugin.entryShape).toBe("main-entry");
    expect(regResult.plugin.eagerActivation).toBe(true);

    const actResult = await activatePlugin({
      registered: regResult.plugin,
      pluginDataRoot: dataRoot,
    });
    expect(actResult.ok).toBe(true);
    if (!actResult.ok) return;

    expect(actResult.plugin.entryShape).toBe("main-entry");
    expect(actResult.plugin.manifest.id).toBe("@test/hello");

    // activate() should have logged via ctx.log
    const infoCalls = electronLog.info.mock.calls;
    const activated = infoCalls.find(
      (c: unknown[]) => c[1] === "plugin-a activated"
    );
    expect(activated).toBeDefined();
  });

  it("SDK no longer exports ambient namespaces — lazy require gets no log/commands/events/data", async () => {
    const dispatcher = createEventDispatcher();
    const gate = makeGate(
      { pluginId: "@test/no-ambient", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    // Plugin that lazily requires the SDK during activate() and verifies
    // the ambient namespaces are absent.
    const pluginDir = path.join(tmpRoot, "@test", "no-ambient");
    mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@test/no-ambient",
        version: "0.1.0",
        engines: { lore: "^1.0.0" },
        plugin: { main: "dist/main.js" },
      })
    );
    writeFileSync(
      path.join(pluginDir, "dist", "main.js"),
      `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register(reg) { reg.activateEagerly(); return undefined; },
          activate(ctx) {
            const sdk = require('@lore-vcs/desktop-plugins-sdk');
            // Ambient namespaces were deleted — these should not exist.
            globalThis.__ambientCheck__ = {
              hasLog: typeof sdk.log !== 'undefined',
              hasCommands: typeof sdk.commands !== 'undefined',
              hasEvents: typeof sdk.events !== 'undefined',
              hasData: typeof sdk.data !== 'undefined',
            };
          },
          deactivate() {}
        }));
      `
    );

    const reg = loadAndRegisterPlugin({
      manifest: {
        id: "@test/no-ambient",
        version: "0.1.0",
        main: "dist/main.js",
        access: [],
        enginesLore: "^1.0.0",
        trust: "unsigned",
      },
      pluginPath: pluginDir,
      source: "bundled",
      dispatcher,
      getGate: () => gate,
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const actResult = await activatePlugin({
      registered: reg.plugin,
      pluginDataRoot: dataRoot,
    });
    expect(actResult.ok).toBe(true);

    const check = (globalThis as Record<string, unknown>).__ambientCheck__ as {
      hasLog: boolean;
      hasCommands: boolean;
      hasEvents: boolean;
      hasData: boolean;
    };
    expect(check.hasLog).toBe(false);
    expect(check.hasCommands).toBe(false);
    expect(check.hasEvents).toBe(false);
    expect(check.hasData).toBe(false);

    delete (globalThis as Record<string, unknown>).__ambientCheck__;
  });

  it("keeps the text of a plain string thrown during require", () => {
    const { pluginPath, manifest } = writePlugin(tmpRoot, {
      id: "@t/throws-string",
      mainSource: 'throw "plain boom";',
    });
    const result = loadAndRegisterPlugin({
      manifest,
      pluginPath,
      source: "dev",
      dispatcher: createEventDispatcher(),
      getGate: () => null,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      kind: "require-failed",
      message: "plain boom",
    });
  });

  it("keeps message and stack of a thrown error-like object", () => {
    const { pluginPath, manifest } = writePlugin(tmpRoot, {
      id: "@t/throws-object",
      mainSource: 'throw { message: "obj boom", stack: "obj stack" };',
    });
    const result = loadAndRegisterPlugin({
      manifest,
      pluginPath,
      source: "dev",
      dispatcher: createEventDispatcher(),
      getGate: () => null,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      kind: "require-failed",
      message: "obj boom",
      stack: "obj stack",
    });
  });

  it("does not throw when a thrown null-prototype object cannot be stringified", () => {
    const { pluginPath, manifest } = writePlugin(tmpRoot, {
      id: "@t/throws-nullproto",
      mainSource: "throw Object.create(null);",
    });
    const result = loadAndRegisterPlugin({
      manifest,
      pluginPath,
      source: "dev",
      dispatcher: createEventDispatcher(),
      getGate: () => null,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("require-failed");
    expect(result.error.message).toBeTruthy();
  });

  it("Phase A failure cleans up bridge without touching activate", () => {
    const dispatcher = createEventDispatcher();

    const result = loadAndRegisterPlugin({
      manifest: {
        id: "@test/missing",
        version: "0.1.0",
        main: "dist/main.js",
        access: [],
        enginesLore: "^1.0.0",
        trust: "unsigned",
      },
      pluginPath: path.join(tmpRoot, "nonexistent"),
      source: "bundled",
      dispatcher,
      getGate: () => null,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("require-failed");
  });
});

// ---------------------------------------------------------------------------
// ctx.pluginDataPath lives under the injected plugin-data root
//
// It used to be <pluginPath>/data, which for a packaged plugin is inside the
// signed app bundle and for a bundled/dev plugin in development is inside the
// working tree the repository watcher is watching. Every assertion below is
// read from the context the host actually handed the plugin, so reinstating
// the old join fails them.
// ---------------------------------------------------------------------------
describe("ctx.pluginDataPath", () => {
  const PLUGIN_ID = "@test/data-path";
  const ENCODED_ID = "%40test%2Fdata-path";

  const reportingSource = `
    const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
    module.exports.default = definePluginMain(() => ({
      register(reg) { reg.activateEagerly(); return undefined; },
      activate(ctx) { globalThis.__dataPath__ = ctx.pluginDataPath; },
      deactivate() {}
    }));
  `;

  function reportedDataPath(): string | undefined {
    return (globalThis as Record<string, unknown>).__dataPath__ as
      | string
      | undefined;
  }

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__dataPath__;
  });

  // `manifestId` separate from the fixture id so a hostile id can be fed to
  // the loader without writing a fixture at a hostile location on disk.
  async function activateReporter(opts: {
    source: PluginSource;
    fixtureId?: string;
    manifestId?: string;
  }) {
    const fixtureId = opts.fixtureId ?? PLUGIN_ID;
    const fixture = writePlugin(tmpRoot, {
      id: fixtureId,
      mainSource: reportingSource,
    });
    const reg = loadAndRegisterPlugin({
      manifest: { ...fixture.manifest, id: opts.manifestId ?? fixtureId },
      pluginPath: fixture.pluginPath,
      source: opts.source,
      dispatcher: createEventDispatcher(),
      getGate: () => null,
    });
    if (!reg.ok) throw new Error(`Phase A failed: ${reg.error.message}`);
    const createChannelForPlugin = vi.fn();
    const result = await activatePlugin({
      registered: reg.plugin,
      pluginDataRoot: dataRoot,
      createChannelForPlugin,
    });
    return {
      result,
      pluginPath: fixture.pluginPath,
      registered: reg.plugin,
      createChannelForPlugin,
    };
  }

  // Source makes no difference: bundled, user-installed and dev-linked
  // plugins all get <plugin-data root>/<encoded id>.
  it.each<PluginSource>(["bundled", "user", "dev"])(
    "a %s plugin gets <root>/<encoded id>, created, outside its own folder",
    async (source) => {
      const { result, pluginPath } = await activateReporter({ source });
      expect(result.ok).toBe(true);

      const dataPath = reportedDataPath();
      expect(dataPath).toBe(path.join(dataRoot, ENCODED_ID));
      // The root itself did not exist beforehand — first launch must work.
      expect(existsSync(dataPath!)).toBe(true);
      expect(existsSync(path.join(pluginPath, "data"))).toBe(false);
      expect(dataPath!.startsWith(pluginPath)).toBe(false);
    }
  );

  it("encodes a traversal-shaped id into one directory inside the root", async () => {
    const { result } = await activateReporter({
      source: "user",
      fixtureId: "@test/traversal",
      manifestId: "../escape",
    });
    expect(result.ok).toBe(true);
    expect(reportedDataPath()).toBe(path.join(dataRoot, "..%2Fescape"));
    expect(existsSync(path.join(tmpRoot, "escape"))).toBe(false);
  });

  it("refuses to activate an id that would resolve outside the root", async () => {
    const { result } = await activateReporter({
      source: "user",
      fixtureId: "@test/dotdot",
      manifestId: "..",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("activate-failed");
    expect(result.error.message).toMatch(/not a direct child/);
    // activate() never ran, so no path was handed out at all.
    expect(reportedDataPath()).toBeUndefined();
  });

  // A link planted at plugin-data/<id> before activation. mkdirSync with
  // recursive: true is satisfied by it, so only the post-create check stands
  // between the plugin and wherever the link points.
  describe("a pre-existing entry at the leaf", () => {
    const leaf = () => path.join(dataRoot, ENCODED_ID);

    async function expectRefused(message: RegExp) {
      const { result, registered, createChannelForPlugin } =
        await activateReporter({ source: "user" });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("activate-failed");
      expect(result.error.message).toMatch(message);
      expect(reportedDataPath()).toBeUndefined();
      expect(createChannelForPlugin).not.toHaveBeenCalled();
      expect(() => registered.bridge.log("info", ["after"])).toThrowError(
        /bridge has been disposed/
      );
      // Rejected, not repaired: the link is still there.
      expect(lstatSync(leaf()).isSymbolicLink()).toBe(true);
    }

    it("refuses a leaf symlinked to a folder outside plugin-data and writes nothing there", async () => {
      const outside = path.join(tmpRoot, "outside");
      mkdirSync(outside, { recursive: true });
      mkdirSync(dataRoot, { recursive: true });
      symlinkSync(outside, leaf(), "dir");

      await expectRefused(/not a plain directory/);
      expect(readdirSync(outside)).toEqual([]);
    });

    it("refuses a leaf symlinked to another plugin's directory inside plugin-data", async () => {
      const sibling = path.join(dataRoot, "%40test%2Fother");
      mkdirSync(sibling, { recursive: true });
      writeFileSync(path.join(sibling, "state.json"), "{}");
      symlinkSync(sibling, leaf(), "dir");

      await expectRefused(/not a plain directory/);
      expect(readdirSync(sibling)).toEqual(["state.json"]);
    });

    it("accepts an existing plain directory and keeps what is in it", async () => {
      mkdirSync(leaf(), { recursive: true });
      writeFileSync(path.join(leaf(), "state.json"), "{}");

      const { result } = await activateReporter({ source: "user" });
      expect(result.ok).toBe(true);
      expect(reportedDataPath()).toBe(leaf());
      expect(readdirSync(leaf())).toEqual(["state.json"]);
    });
  });

  // The SDK promises the directory exists before activate(), so a failed
  // mkdir refuses activation rather than handing out a missing path. Forced
  // by structure, not permissions, so it fails identically when run as root.
  describe("a data directory that cannot be created", () => {
    async function expectMkdirRefused(code: RegExp) {
      const { result, registered, createChannelForPlugin } =
        await activateReporter({ source: "user" });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("activate-failed");
      expect(result.error.message).toContain(
        `could not create data directory ${path.join(dataRoot, ENCODED_ID)} for ${PLUGIN_ID}`
      );
      expect(result.error.message).toMatch(code);
      expect(reportedDataPath()).toBeUndefined();
      expect(createChannelForPlugin).not.toHaveBeenCalled();
      expect(() => registered.bridge.log("info", ["after"])).toThrowError(
        /bridge has been disposed/
      );
    }

    it("refuses activation when the plugin-data root is a regular file", async () => {
      writeFileSync(dataRoot, "not a directory");

      await expectMkdirRefused(/ENOTDIR|EEXIST/);
      // Rejected, not repaired.
      expect(lstatSync(dataRoot).isFile()).toBe(true);
    });

    it("refuses activation when a regular file sits at the leaf", async () => {
      mkdirSync(dataRoot, { recursive: true });
      writeFileSync(path.join(dataRoot, ENCODED_ID), "");

      await expectMkdirRefused(/EEXIST/);
      expect(lstatSync(path.join(dataRoot, ENCODED_ID)).isFile()).toBe(true);
    });
  });
});

// Load-time containment. The dev link check (assertBuiltOutput) refuses an
// escaping entry before a folder is mounted, so these drive Phase A directly:
// a folder linked in an earlier session, or named by --plugin-dev-path, can be
// symlinked after it was judged, and require() must not follow it out.
describe("plugin.main containment", () => {
  function manifestFor(main = "dist/main.js"): PluginManifest {
    return {
      id: "@test/containment",
      version: "0.1.0",
      main,
      access: [],
      enginesLore: "^1.0.0",
      trust: "unsigned",
    };
  }

  function load(pluginPath: string, main?: string) {
    return loadAndRegisterPlugin({
      manifest: manifestFor(main),
      pluginPath,
      source: "dev",
      dispatcher: createEventDispatcher(),
      getGate: () => null,
    });
  }

  function emptyPlugin(): string {
    const dir = path.join(tmpRoot, "@test", "containment");
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  // A real, loadable entry outside the plugin folder: require() on its own
  // would evaluate it happily, so only the containment check refuses these.
  function outsideBuild(name: string): string {
    const dir = path.join(tmpRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "main.js"), pluginSourceA);
    return dir;
  }

  // `named` is the path the message must report. For a symlink escape that is
  // the real target outside the folder, never the lexical path inside it.
  function expectEscape(result: ReturnType<typeof load>, named: string) {
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("require-failed");
    expect(result.error.message).toBe(
      `plugin.main resolved outside plugin directory: ${named}`
    );
  }

  it("refuses a dist symlinked outside the plugin folder, naming the real target", () => {
    const dir = emptyPlugin();
    const outside = outsideBuild("outside-dist");
    symlinkSync(outside, path.join(dir, "dist"));

    // tmpRoot is not canonical on macOS (/var -> /private/var), so this also
    // pins that the reported target is the realpath.
    expectEscape(load(dir), realpathSync.native(path.join(outside, "main.js")));
  });

  it("refuses an entry file symlinked outside the plugin folder, naming the real target", () => {
    const dir = emptyPlugin();
    const outside = outsideBuild("outside-file");
    mkdirSync(path.join(dir, "dist"));
    symlinkSync(
      path.join(outside, "main.js"),
      path.join(dir, "dist", "main.js")
    );

    expectEscape(load(dir), realpathSync.native(path.join(outside, "main.js")));
  });

  // "dist/main" names no file on disk; require() loads dist/main.js through
  // the link, so containment is judged on what the entry resolves to.
  it("refuses an extensionless entry that resolves outside the plugin folder", () => {
    const dir = emptyPlugin();
    const outside = outsideBuild("outside-ext");
    symlinkSync(outside, path.join(dir, "dist"));

    expectEscape(
      load(dir, "dist/main"),
      realpathSync.native(path.join(outside, "main.js"))
    );
  });

  // Refused before resolution, so the lexical path is the one that escaped.
  // parseManifest rejects ".." upstream; this drives the loader's own guard.
  it("names the lexical path when plugin.main escapes before resolution", () => {
    const dir = emptyPlugin();

    expectEscape(load(dir, "../escape.js"), path.resolve(dir, "../escape.js"));
  });

  it("loads an extensionless entry that stays inside the plugin folder", () => {
    const dir = emptyPlugin();
    mkdirSync(path.join(dir, "dist"));
    writeFileSync(path.join(dir, "dist", "main.js"), pluginSourceA);

    expect(load(dir, "dist/main").ok).toBe(true);
  });

  it("loads an entry behind a symlink that stays inside the plugin folder", () => {
    const dir = emptyPlugin();
    mkdirSync(path.join(dir, "build"));
    writeFileSync(path.join(dir, "build", "main.js"), pluginSourceA);
    symlinkSync("./build", path.join(dir, "dist"));

    expect(load(dir).ok).toBe(true);
  });

  it("loads a plugin whose dist is a real directory", () => {
    const fixture = writePlugin(tmpRoot, {
      id: "@test/containment",
      mainSource: pluginSourceA,
    });

    expect(load(fixture.pluginPath).ok).toBe(true);
  });
});

describe("invalid-module", () => {
  function load(id: string, mainSource: string) {
    const fixture = writePlugin(tmpRoot, { id, mainSource });
    return loadAndRegisterPlugin({
      manifest: fixture.manifest,
      pluginPath: fixture.pluginPath,
      source: "bundled",
      dispatcher: createEventDispatcher(),
      getGate: () => null,
    });
  }

  it("names module.exports when the branded entry is not the default export", () => {
    const result = load(
      "@test/cjs-assigned",
      `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports = definePluginMain(() => ({
          register() { return undefined; },
          activate() {},
          deactivate() {}
        }));
      `
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "invalid-module",
      message:
        "plugin module must default-export a definePluginMain() entry — " +
        "found it on module.exports; use `export default` (or `module.exports.default =`)",
    });
  });

  it("gives the plain message when no branded entry is exported at all", () => {
    const result = load("@test/no-entry", `module.exports.default = {};`);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({
      kind: "invalid-module",
      message: "plugin module must default-export a definePluginMain() entry",
    });
  });
});

describe("register-failed", () => {
  type Probe = {
    activateCalls: number;
    regLog?: { info: (m: string) => void };
  };

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__registerProbe__;
  });

  function probe(): Probe {
    return (globalThis as Record<string, unknown>).__registerProbe__ as Probe;
  }

  // register() stashes reg.log so the test can tell whether the Phase A
  // bridge was disposed: a disposed bridge's log throws.
  function loadWithRegister(id: string, registerBody: string) {
    (globalThis as Record<string, unknown>).__registerProbe__ = {
      activateCalls: 0,
    };
    const fixture = writePlugin(tmpRoot, {
      id,
      mainSource: `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register(reg) {
            globalThis.__registerProbe__.regLog = reg.log;
            ${registerBody}
          },
          activate() { globalThis.__registerProbe__.activateCalls++; },
          deactivate() {}
        }));
      `,
    });
    const createChannelForPlugin = vi.fn();
    const result = loadAndRegisterPlugin({
      manifest: fixture.manifest,
      pluginPath: fixture.pluginPath,
      source: "bundled",
      dispatcher: createEventDispatcher(),
      getGate: () => null,
      createChannelForPlugin,
    });
    return { result, createChannelForPlugin };
  }

  function expectRegisterFailed(
    loaded: ReturnType<typeof loadWithRegister>,
    message: string | RegExp
  ) {
    const { result, createChannelForPlugin } = loaded;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("register-failed");
    expect(result.error.message).toMatch(message);
    // No record means activatePlugin() can never be reached for it.
    expect(probe().activateCalls).toBe(0);
    expect(() => probe().regLog!.info("after failure")).toThrowError(
      /bridge has been disposed/
    );
    // Channels are allocated in Phase B only, so there is none to reclaim.
    expect(createChannelForPlugin).not.toHaveBeenCalled();
  }

  it("a throwing register() fails Phase A and disposes the bridge", () => {
    expectRegisterFailed(
      loadWithRegister("@test/register-throws", "throw new Error('reg boom');"),
      "reg boom"
    );
  });

  it("a register() returning a Promise is rejected without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      expectRegisterFailed(
        loadWithRegister(
          "@test/register-async",
          "reg.activateEagerly(); return Promise.reject(new Error('async reg boom'));"
        ),
        /must return undefined, got a Promise/
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a register() returning an object whose then getter throws is rejected", () => {
    expectRegisterFailed(
      loadWithRegister(
        "@test/register-hostile",
        "return { get then() { throw new Error('getter boom'); } };"
      ),
      /must return undefined, got object/
    );
  });

  // The plugin observes its own rejection first, so the only thing under test
  // is that the hostile accessors cannot throw out of Phase A.
  it("a register() returning a hostile Promise is rejected without throwing", () => {
    expectRegisterFailed(
      loadWithRegister(
        "@test/register-hostile-promise",
        `const p = Promise.reject(new Error('hostile'));
         p.then(undefined, () => {});
         Object.defineProperty(p, 'constructor', { get() { throw new Error('ctor boom'); } });
         p.catch = () => { throw new Error('catch boom'); };
         return p;`
      ),
      /must return undefined, got a Promise/
    );
  });

  it("a register() returning any other value is rejected", () => {
    expectRegisterFailed(
      loadWithRegister("@test/register-value", "return 42;"),
      /must return undefined, got number/
    );
  });
});

describe("buildDataNamespace non-function callback rejection", () => {
  it("ctx.data.on(key, notAFunction) throws TypeError naming the function and key", async () => {
    const dispatcher = createEventDispatcher();
    const gate = makeGate(
      { pluginId: "@test/bad-cb", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    // Plugin that calls ctx.data.on with a non-function callback and
    // captures the thrown error on a global.
    const pluginDir = path.join(tmpRoot, "@test", "bad-cb");
    mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@test/bad-cb",
        version: "0.1.0",
        engines: { lore: "^1.0.0" },
        plugin: { main: "dist/main.js" },
      })
    );
    writeFileSync(
      path.join(pluginDir, "dist", "main.js"),
      `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register(reg) { reg.activateEagerly(); return undefined; },
          activate(ctx) {
            try {
              ctx.data.on("my.key", { not: "a function" });
            } catch (e) {
              globalThis.__badCbError__ = e;
            }
          },
          deactivate() {}
        }));
      `
    );

    const reg = loadAndRegisterPlugin({
      manifest: {
        id: "@test/bad-cb",
        version: "0.1.0",
        main: "dist/main.js",
        access: [],
        enginesLore: "^1.0.0",
        trust: "unsigned",
      },
      pluginPath: pluginDir,
      source: "bundled",
      dispatcher,
      getGate: () => gate,
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const result = await activatePlugin({
      registered: reg.plugin,
      pluginDataRoot: dataRoot,
    });
    expect(result.ok).toBe(true);

    const err = (globalThis as Record<string, unknown>).__badCbError__ as Error;
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toContain("data.on()");
    expect(err.message).toContain("my.key");

    delete (globalThis as Record<string, unknown>).__badCbError__;
  });
});

// ---------------------------------------------------------------------------
// buildDataNamespace dual-park teardown
// ---------------------------------------------------------------------------
// ctx.data.on for a key that neither side has exposed yet registers on BOTH
// sides (local registry park + renderer mirror subscription). Disposing must
// unwind both, including after the local side has exposed the key and
// promoted the parked callback.

describe("buildDataNamespace dual-park teardown", () => {
  function writeDualParkPlugin(dir: string, id: string): string {
    const pluginDir = path.join(dir, ...id.split("/"));
    mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: id,
        version: "0.1.0",
        engines: { lore: "^1.0.0" },
        plugin: { main: "dist/main.js" },
      })
    );
    writeFileSync(
      path.join(pluginDir, "dist", "main.js"),
      `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register(reg) { reg.activateEagerly(); return undefined; },
          activate(ctx) {
            globalThis.__dualParkValues__ = [];
            // Fully-qualified own key: on the main side a BARE key is a host
            // key (route's isHostKey is unconditional there) and would go to
            // bridge.data instead of the dual-park path.
            globalThis.__dualParkSub__ = ctx.data.on(
              "plugin:" + ctx.pluginId + "/mirrored",
              (v) => { globalThis.__dualParkValues__.push(v); }
            );
          },
          deactivate() {}
        }));
      `
    );
    return pluginDir;
  }

  it("disposing a dual-parked subscription tears down BOTH the local park and the mirror", async () => {
    const PLUGIN_ID = "@test/dual-park";
    const dispatcher = createEventDispatcher();
    const gate = makeGate(
      { pluginId: PLUGIN_ID, grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const pluginDir = writeDualParkPlugin(tmpRoot, PLUGIN_ID);

    const dataRegistry = createPluginDataRegistry();
    const channelMessages: Array<{ kind: string; subId?: string }> = [];
    const dataMirror = createMainDataMirror({
      sendChannelMessage: (_callerId, message) => {
        channelMessages.push(message as { kind: string; subId?: string });
      },
    });

    const reg = loadAndRegisterPlugin({
      manifest: {
        id: PLUGIN_ID,
        version: "0.1.0",
        main: "dist/main.js",
        access: [],
        enginesLore: "^1.0.0",
        trust: "unsigned",
      },
      pluginPath: pluginDir,
      source: "bundled",
      dispatcher,
      getGate: () => gate,
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const result = await activatePlugin({
      registered: reg.plugin,
      pluginDataRoot: dataRoot,
      dataRegistry,
      dataMirror,
    });
    expect(result.ok).toBe(true);

    const g = globalThis as Record<string, unknown>;
    const sub = g.__dualParkSub__ as { dispose(): void };
    const values = g.__dualParkValues__ as unknown[];

    // Remote half: a mirror subscription was opened for the unexposed key.
    expect(
      channelMessages.filter((m) => m.kind === "rdata-subscribe")
    ).toHaveLength(1);

    // Local half: the main registry exposes the key, so the parked callback
    // is promoted and fires replay-1.
    const handle = dataRegistry.expose(PLUGIN_ID, "mirrored", 1);
    expect(values).toEqual([1]);

    sub.dispose();

    // Remote half torn down.
    expect(
      channelMessages.filter((m) => m.kind === "rdata-unsubscribe")
    ).toHaveLength(1);

    // Local half torn down: the promoted callback receives no further sets.
    handle.set(2);
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(values).toEqual([1]);

    handle.dispose();
    dataMirror.dispose();
    delete g.__dualParkSub__;
    delete g.__dualParkValues__;
  });
});

describe("Phase B nested and overlapping activation", () => {
  // Helper: creates a plugin whose activate() calls a global hook, allowing
  // the test to trigger nested activatePlugin() calls from inside activate().
  function writeHookPlugin(
    dir: string,
    id: string,
    hookName: string
  ): { pluginPath: string; manifest: PluginManifest } {
    const pluginDir = path.join(dir, ...id.split("/"));
    mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: id,
        version: "0.1.0",
        engines: { lore: "^1.0.0" },
        plugin: { main: "dist/main.js" },
      })
    );
    writeFileSync(
      path.join(pluginDir, "dist", "main.js"),
      `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register(reg) { reg.activateEagerly(); return undefined; },
          async activate() {
            if (globalThis.${hookName}) {
              await globalThis.${hookName}();
            }
          },
          deactivate() {}
        }));
      `
    );
    return {
      pluginPath: pluginDir,
      manifest: {
        id,
        version: "0.1.0",
        main: "dist/main.js",
        access: [],
        enginesLore: "^1.0.0",
        trust: "unsigned",
      },
    };
  }

  it("nested activation succeeds: A's activate() wakes dormant C", async () => {
    const dispatcher = createEventDispatcher();
    const gateA = makeGate(
      { pluginId: "@test/nest-a", grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const gateC = makeGate(
      { pluginId: "@test/nest-c", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    const fixtureC = writePlugin(tmpRoot, {
      id: "@test/nest-c",
      mainSource: `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register(reg) { reg.activateEagerly(); return undefined; },
          activate() {},
          deactivate() {}
        }));
      `,
    });

    const regC = loadAndRegisterPlugin({
      manifest: fixtureC.manifest,
      pluginPath: fixtureC.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gateC,
    });
    expect(regC.ok).toBe(true);
    if (!regC.ok) return;

    let nestedResult: Awaited<ReturnType<typeof activatePlugin>> | null = null;

    const fixtureA = writeHookPlugin(tmpRoot, "@test/nest-a", "__nestHookA__");
    const regA = loadAndRegisterPlugin({
      manifest: fixtureA.manifest,
      pluginPath: fixtureA.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gateA,
    });
    expect(regA.ok).toBe(true);
    if (!regA.ok) return;

    // A's activate() triggers activatePlugin(C); both should succeed.
    (globalThis as Record<string, unknown>).__nestHookA__ = async () => {
      nestedResult = await activatePlugin({
        registered: regC.plugin,
        pluginDataRoot: dataRoot,
      });
    };

    try {
      const resultA = await activatePlugin({
        registered: regA.plugin,
        pluginDataRoot: dataRoot,
      });
      expect(resultA.ok).toBe(true);

      expect(nestedResult).not.toBeNull();
      expect(nestedResult!.ok).toBe(true);
      if (nestedResult!.ok) {
        expect(nestedResult!.plugin.manifest.id).toBe("@test/nest-c");
      }
    } finally {
      delete (globalThis as Record<string, unknown>).__nestHookA__;
    }
  });

  it("sequential Phase B activations succeed", async () => {
    const dispatcher = createEventDispatcher();
    const gateA = makeGate(
      { pluginId: "@test/seq-a", grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const gateB = makeGate(
      { pluginId: "@test/seq-b", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    const fixtureA = writePlugin(tmpRoot, {
      id: "@test/seq-a",
      mainSource: pluginSourceA,
    });
    const fixtureB = writePlugin(tmpRoot, {
      id: "@test/seq-b",
      mainSource: pluginSourceB,
    });

    const regA = loadAndRegisterPlugin({
      manifest: fixtureA.manifest,
      pluginPath: fixtureA.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gateA,
    });
    const regB = loadAndRegisterPlugin({
      manifest: fixtureB.manifest,
      pluginPath: fixtureB.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gateB,
    });
    expect(regA.ok).toBe(true);
    expect(regB.ok).toBe(true);
    if (!regA.ok || !regB.ok) return;

    const resultA = await activatePlugin({
      registered: regA.plugin,
      pluginDataRoot: dataRoot,
    });
    expect(resultA.ok).toBe(true);

    const resultB = await activatePlugin({
      registered: regB.plugin,
      pluginDataRoot: dataRoot,
    });
    expect(resultB.ok).toBe(true);
  });

  it("overlapping activations of two plugins each keep their own bridge, gate and channel", async () => {
    const dispatcher = createEventDispatcher();
    const subscribeSpy = vi.spyOn(dispatcher, "subscribe");
    let releaseA!: () => void;
    const overlap = {
      entered: [] as string[],
      parks: {
        "@test/ov-a": new Promise<void>((resolve) => {
          releaseA = resolve;
        }),
      } as Record<string, Promise<void>>,
    };
    (globalThis as Record<string, unknown>).__overlap__ = overlap;

    // Capabilities are used only after the park, so A touches its ctx after
    // B's whole activation has run in between.
    const source = `
      const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
      module.exports.default = definePluginMain(() => ({
        register() { return undefined; },
        async activate(ctx) {
          const o = globalThis.__overlap__;
          o.entered.push(ctx.pluginId);
          await o.parks[ctx.pluginId];
          ctx.events.on('file:opened', () => {});
          ctx.register({ owner: ctx.pluginId });
          ctx.log.info('activated');
        },
        deactivate() {}
      }));
    `;

    function setUp(id: string) {
      const gate = makeGate(
        { pluginId: id, grants: parseAccess(["events:file:opened"]) },
        { onDenial: () => {} }
      );
      const channel = { registerDomain: vi.fn(() => ({ dispose: vi.fn() })) };
      const createChannelForPlugin = vi.fn(() => channel as never);
      const fixture = writePlugin(tmpRoot, { id, mainSource: source });
      const reg = loadAndRegisterPlugin({
        manifest: fixture.manifest,
        pluginPath: fixture.pluginPath,
        source: "bundled",
        dispatcher,
        getGate: () => gate,
        createChannelForPlugin,
      });
      if (!reg.ok) throw new Error(`Phase A failed: ${reg.error.message}`);
      return { registered: reg.plugin, gate, channel, createChannelForPlugin };
    }

    const a = setUp("@test/ov-a");
    const b = setUp("@test/ov-b");

    try {
      const pendingA = activatePlugin({
        registered: a.registered,
        pluginDataRoot: dataRoot,
        createChannelForPlugin: a.createChannelForPlugin,
      });
      expect(overlap.entered).toEqual(["@test/ov-a"]);

      const resultB = await activatePlugin({
        registered: b.registered,
        pluginDataRoot: dataRoot,
        createChannelForPlugin: b.createChannelForPlugin,
      });
      expect(resultB.ok).toBe(true);
      expect(subscribeSpy.mock.calls.map((c) => c[0])).toEqual(["@test/ov-b"]);

      releaseA();
      const resultA = await pendingA;
      expect(resultA.ok).toBe(true);

      expect(subscribeSpy.mock.calls.map((c) => [c[0], c[1], c[2]])).toEqual([
        ["@test/ov-b", b.gate, "file:opened"],
        ["@test/ov-a", a.gate, "file:opened"],
      ]);
      expect(a.channel.registerDomain.mock.calls).toEqual([
        [{ owner: "@test/ov-a" }],
      ]);
      expect(b.channel.registerDomain.mock.calls).toEqual([
        [{ owner: "@test/ov-b" }],
      ]);
      expect(electronLog.info).toHaveBeenCalledWith(
        "[@test/ov-a]",
        "activated"
      );
      expect(electronLog.info).toHaveBeenCalledWith(
        "[@test/ov-b]",
        "activated"
      );
    } finally {
      delete (globalThis as Record<string, unknown>).__overlap__;
    }
  });

  it("bridge global is never set during load or activate", async () => {
    const dispatcher = createEventDispatcher();
    const gate = makeGate(
      { pluginId: "@test/no-global", grants: parseAccess([]) },
      { onDenial: () => {} }
    );

    const pluginDir = path.join(tmpRoot, "@test", "no-global");
    mkdirSync(path.join(pluginDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@test/no-global",
        version: "0.1.0",
        engines: { lore: "^1.0.0" },
        plugin: { main: "dist/main.js" },
      })
    );
    writeFileSync(
      path.join(pluginDir, "dist", "main.js"),
      `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        // Observe the bridge global at both require() and activate() time.
        globalThis.__bridgeAtRequire__ = globalThis.__urcMainBridge__;
        module.exports.default = definePluginMain(() => ({
          register(reg) { reg.activateEagerly(); return undefined; },
          activate() {
            globalThis.__bridgeAtActivate__ = globalThis.__urcMainBridge__;
          },
          deactivate() {}
        }));
      `
    );

    const reg = loadAndRegisterPlugin({
      manifest: {
        id: "@test/no-global",
        version: "0.1.0",
        main: "dist/main.js",
        access: [],
        enginesLore: "^1.0.0",
        trust: "unsigned",
      },
      pluginPath: pluginDir,
      source: "bundled",
      dispatcher,
      getGate: () => gate,
    });
    expect(reg.ok).toBe(true);
    if (!reg.ok) return;

    const result = await activatePlugin({
      registered: reg.plugin,
      pluginDataRoot: dataRoot,
    });
    expect(result.ok).toBe(true);

    // The bridge global is never seeded — plugins receive their bridge
    // via ctx, not via globalThis.
    expect(
      (globalThis as Record<string, unknown>).__bridgeAtRequire__
    ).toBeUndefined();
    expect(
      (globalThis as Record<string, unknown>).__bridgeAtActivate__
    ).toBeUndefined();

    delete (globalThis as Record<string, unknown>).__bridgeAtRequire__;
    delete (globalThis as Record<string, unknown>).__bridgeAtActivate__;
  });
});

describe("activate() failure runs deactivate()", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as Record<string, unknown>).__failedActivate__;
  });

  type Probe = {
    ticks: number;
    deactivateCalls: number;
    releaseDeactivate?: () => void;
  };

  function probe(): Probe {
    return (globalThis as Record<string, unknown>).__failedActivate__ as Probe;
  }

  // activate() starts an interval that bumps a counter, then throws. Only
  // deactivate() can stop it, so a growing counter after the failure is the
  // leak itself.
  function registerLeakyPlugin(id: string, deactivateBody: string) {
    (globalThis as Record<string, unknown>).__failedActivate__ = {
      ticks: 0,
      deactivateCalls: 0,
    };
    const fixture = writePlugin(tmpRoot, {
      id,
      mainSource: `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        let timer;
        module.exports.default = definePluginMain(() => ({
          register() { return undefined; },
          async activate() {
            timer = setInterval(() => { globalThis.__failedActivate__.ticks++; }, 10);
            await Promise.resolve();
            throw new Error('activate boom');
          },
          deactivate(ctx) {
            globalThis.__failedActivate__.deactivateCalls++;
            ${deactivateBody}
          }
        }));
      `,
    });
    const gate = makeGate(
      { pluginId: id, grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const reg = loadAndRegisterPlugin({
      manifest: fixture.manifest,
      pluginPath: fixture.pluginPath,
      source: "bundled",
      dispatcher: createEventDispatcher(),
      getGate: () => gate,
    });
    if (!reg.ok) throw new Error(`Phase A failed: ${reg.error.message}`);
    return reg.plugin;
  }

  it("calls deactivate() so a resource allocated before the throw is released", async () => {
    const registered = registerLeakyPlugin(
      "@test/leaky",
      "clearInterval(timer);"
    );

    const result = await activatePlugin({
      registered,
      pluginDataRoot: dataRoot,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("activate-failed");
    expect(result.error.message).toBe("activate boom");
    expect(probe().deactivateCalls).toBe(1);

    const ticksAtFailure = probe().ticks;
    await vi.advanceTimersByTimeAsync(100);
    expect(probe().ticks).toBe(ticksAtFailure);
  });

  it("runs deactivate() before disposing the bridge, so ctx.log still works", async () => {
    const registered = registerLeakyPlugin(
      "@test/leaky-log",
      "clearInterval(timer); ctx.log.info('cleanup after failed activate');"
    );
    const disposeSpy = vi.spyOn(registered.bridge, "dispose");

    await activatePlugin({ registered, pluginDataRoot: dataRoot });

    expect(electronLog.info).toHaveBeenCalledWith(
      "[@test/leaky-log]",
      "cleanup after failed activate"
    );
    expect(electronLog.error).not.toHaveBeenCalled();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("a throwing deactivate() is logged and does not replace the activate error", async () => {
    const registered = registerLeakyPlugin(
      "@test/leaky-throw",
      "clearInterval(timer); throw new Error('deactivate boom');"
    );
    const disposeSpy = vi.spyOn(registered.bridge, "dispose");

    const result = await activatePlugin({
      registered,
      pluginDataRoot: dataRoot,
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toBe("activate boom");
    expect(electronLog.error).toHaveBeenCalledWith(
      "[@test/leaky-throw] deactivate-failed: deactivate boom"
    );
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("a deactivate() that overruns the timeout keeps the bridge until it settles", async () => {
    const registered = registerLeakyPlugin(
      "@test/leaky-hang",
      `clearInterval(timer);
       return new Promise((resolve) => {
         globalThis.__failedActivate__.releaseDeactivate = resolve;
       });`
    );
    const disposeSpy = vi.spyOn(registered.bridge, "dispose");

    const pending = activatePlugin({ registered, pluginDataRoot: dataRoot });
    await vi.advanceTimersByTimeAsync(DEACTIVATE_TIMEOUT_MS);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(electronLog.error).toHaveBeenCalledWith(
      `[@test/leaky-hang] deactivate-failed: @test/leaky-hang: deactivate() exceeded ${DEACTIVATE_TIMEOUT_MS}ms`
    );
    expect(disposeSpy).not.toHaveBeenCalled();

    probe().releaseDeactivate!();
    await vi.advanceTimersByTimeAsync(0);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("removes host event subscriptions made before the throw", async () => {
    const id = "@test/leaky-sub";
    (globalThis as Record<string, unknown>).__failedActivate__ = {
      ticks: 0,
      deactivateCalls: 0,
    };
    const fixture = writePlugin(tmpRoot, {
      id,
      mainSource: `
        const { definePluginMain } = require('@lore-vcs/desktop-plugins-sdk');
        module.exports.default = definePluginMain(() => ({
          register() { return undefined; },
          activate(ctx) {
            ctx.events.on('file:opened', () => { globalThis.__failedActivate__.ticks++; });
            throw new Error('activate boom');
          },
          deactivate() {}
        }));
      `,
    });
    const gate = makeGate(
      { pluginId: id, grants: parseAccess(["events:file:opened"]) },
      { onDenial: () => {} }
    );
    const dispatcher = createEventDispatcher();
    const reg = loadAndRegisterPlugin({
      manifest: fixture.manifest,
      pluginPath: fixture.pluginPath,
      source: "bundled",
      dispatcher,
      getGate: () => gate,
    });
    if (!reg.ok) throw new Error(`Phase A failed: ${reg.error.message}`);

    const result = await activatePlugin({
      registered: reg.plugin,
      pluginDataRoot: dataRoot,
      dispatcher,
    });
    expect(result.ok).toBe(false);

    dispatcher.emit("file:opened", { path: "/x" });
    await vi.advanceTimersByTimeAsync(100);
    expect(probe().ticks).toBe(0);
  });

  it("a deactivate() that rejects after the timeout is logged and still disposes the bridge", async () => {
    const registered = registerLeakyPlugin(
      "@test/leaky-late",
      `clearInterval(timer);
       return new Promise((_resolve, reject) => {
         globalThis.__failedActivate__.releaseDeactivate = () => reject(new Error('late boom'));
       });`
    );
    const disposeSpy = vi.spyOn(registered.bridge, "dispose");

    const pending = activatePlugin({ registered, pluginDataRoot: dataRoot });
    await vi.advanceTimersByTimeAsync(DEACTIVATE_TIMEOUT_MS);
    await pending;
    expect(disposeSpy).not.toHaveBeenCalled();

    probe().releaseDeactivate!();
    await vi.advanceTimersByTimeAsync(0);
    expect(electronLog.error).toHaveBeenCalledWith(
      "[@test/leaky-late] deactivate-failed-after-timeout: late boom"
    );
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// A deactivate() that overruns its timeout keeps its bridge
// ---------------------------------------------------------------------------
//
// `bridge.dispose()` was moved off `deactivatePluginBackend`'s `finally`
// onto the settled path, so a `deactivate()` still running past its timeout
// retains its bridge — and therefore `ctx.log` — for as long as it runs.
// That was argued from FIFO microtask ordering and never asserted:
// the pre-existing `pluginManager.test.ts > times out a deactivate() that
// never resolves` asserts only that shutdown completes inside 4.5 s and that
// an error was logged. Neither implies the bridge survived.
//
// The oracle here is the REAL bridge. `createBridge().log` throws
// "bridge has been disposed" once `dispose()` has run, so a log that succeeds
// after the timeout window is positive evidence of liveness rather than the
// absence of a contrary assertion.
describe("deactivate() timeout keeps the bridge alive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeHangingPlugin() {
    const pluginId = "@test/hang";
    const gate = makeGate(
      { pluginId, grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const dispatcher = createEventDispatcher();
    const bridge = createBridge({ pluginId, getGate: () => gate, dispatcher });
    const disposeSpy = vi.spyOn(bridge, "dispose");

    let resolveDeactivate: (() => void) | undefined;
    const plugin = {
      manifest: { id: pluginId },
      pluginPath: path.join(tmpRoot, "hang"),
      bridge,
      deactivate: () =>
        new Promise<void>((resolve) => {
          resolveDeactivate = resolve;
        }),
    };

    return {
      plugin,
      bridge,
      disposeSpy,
      dispatcher,
      release: () => resolveDeactivate?.(),
    };
  }

  it("does not dispose the bridge on timeout, and an outbound log still works", async () => {
    const { plugin, bridge, disposeSpy, dispatcher, release } =
      makeHangingPlugin();

    const done = deactivatePluginBackend({
      plugin: plugin as never,
      dispatcher,
      timeoutMs: 3000,
    });

    await vi.advanceTimersByTimeAsync(3000);
    await done;

    // (ii) bridge.dispose() has NOT run: deactivate() is still on the stack.
    expect(disposeSpy).not.toHaveBeenCalled();

    // (i) the entire point — ctx.log still works during the window.
    expect(() =>
      bridge.log("info", ["still alive during teardown"])
    ).not.toThrow();
    expect(electronLog.info).toHaveBeenCalledWith(
      "[@test/hang]",
      "still alive during teardown"
    );

    // The bridge is deferred, not leaked: the late continuation disposes it
    // once deactivate() finally settles.
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(() => bridge.log("info", ["after settle"])).toThrowError(
      /bridge has been disposed/
    );
  });

  it("a deactivate() that settles within the timeout disposes on the fast path", async () => {
    const pluginId = "@test/prompt";
    const gate = makeGate(
      { pluginId, grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const dispatcher = createEventDispatcher();
    const bridge = createBridge({ pluginId, getGate: () => gate, dispatcher });
    const disposeSpy = vi.spyOn(bridge, "dispose");

    await deactivatePluginBackend({
      plugin: {
        manifest: { id: pluginId },
        pluginPath: path.join(tmpRoot, "prompt"),
        bridge,
        deactivate: () => Promise.resolve(),
      } as never,
      dispatcher,
      timeoutMs: 3000,
    });

    // Fast path: settled before the timeout, so dispose runs inline. This is
    // the arm that proves `deactivateSettled` actually discriminates rather
    // than the timeout branch simply never being taken.
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("a deactivate() that rejects within the timeout is treated as settled, not timed out", async () => {
    const pluginId = "@test/reject";
    const gate = makeGate(
      { pluginId, grants: parseAccess([]) },
      { onDenial: () => {} }
    );
    const dispatcher = createEventDispatcher();
    const bridge = createBridge({ pluginId, getGate: () => gate, dispatcher });
    const disposeSpy = vi.spyOn(bridge, "dispose");

    await deactivatePluginBackend({
      plugin: {
        manifest: { id: pluginId },
        pluginPath: path.join(tmpRoot, "reject"),
        bridge,
        deactivate: () => Promise.reject(new Error("boom")),
      } as never,
      dispatcher,
      timeoutMs: 3000,
    });

    // A rejection is a settlement: the FIFO continuation sets deactivateSettled
    // before the race's catch reads it, so timedOut is false and disposal is
    // immediate rather than deferred to a continuation that already ran.
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});
