// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createHash } from "crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpath,
  realpathSync,
  renameSync,
  rmSync,
  stat,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yazl from "yazl";

import type { InstallDeps, InstallRuntime } from "../installPluginFromZip";
import type {
  PluginMgmtInstallArgs,
  PluginMgmtInstallProgressPayload,
} from "@shared/plugins/pluginManagementIpc";
import type * as FsModuleNs from "fs";

type FsModule = typeof FsModuleNs;

const HOST_VERSION = "1.3.0";

let workDir: string;
let pluginsRoot: string;
let appPath: string;

// lstatSync is wrapped (not replaced) so a test can prove the provenance
// check refuses a forged path before any filesystem call happens. realpath
// and realpath.native are wrapped too, so a test can simulate the plugins
// root and an installed plugin's path resolving through different methods,
// as on a VFS mount. stat is wrapped so a test can give a fictional
// forbidden-root path the identity of a real one, standing in for an alias
// nothing on this filesystem backs.
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<FsModule>();
  const realpathMock = vi.fn(actual.realpath) as typeof actual.realpath & {
    native: typeof actual.realpath.native;
  };
  realpathMock.native = vi.fn(actual.realpath.native);
  return {
    ...actual,
    lstatSync: vi.fn(actual.lstatSync),
    renameSync: vi.fn(actual.renameSync),
    stat: vi.fn(actual.stat),
    realpath: realpathMock,
  };
});

// Electron stubs must be in place before importing modules that touch `app`.
vi.mock("electron", () => ({
  app: {
    getVersion: () => HOST_VERSION,
    getAppPath: () => appPath,
    isPackaged: false,
    getPath: (name: string) => path.join(workDir, name),
  },
}));

vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: fns, ...fns };
});

// The real registry repo pulls in better-sqlite3, whose native binary is built
// for Electron's ABI and cannot load under vitest. Only makeInstallDeps reads
// it; the install-flow tests inject getInstalled directly.
vi.mock("../../pluginRegistryRepo", () => ({
  getById: vi.fn(() => null),
}));

const { inspectPluginZip, installPluginFromZip, makeInstallDeps } =
  await import("../installPluginFromZip");
const { getById } = await import("../../pluginRegistryRepo");
const { createPickedPaths } = await import("../pickedPaths");
const { lstatSync, renameSync: renameSyncMock } = await import("fs");
const actualFs = await vi.importActual<FsModule>("fs");
const electronLog = (await import("electron-log")).default as unknown as {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

type RuntimeCall = { kind: "retire" | "install"; arg: string };

let calls: RuntimeCall[];
let installError: Error | null;
// Called on every installFromDirectory; lets a test fail only the first
// (incoming) load and let the restored copy load normally.
let installHook: ((dir: string) => void) | null;
let retireHook: (() => void) | null;
let picked: ReturnType<typeof createPickedPaths>;
let confirmInstall: ReturnType<typeof vi.fn>;
let leftoverTempDirs: string[];

const runtime: InstallRuntime = {
  async retire(pluginId) {
    calls.push({ kind: "retire", arg: pluginId });
    retireHook?.();
  },
  async installFromDirectory(dir) {
    calls.push({ kind: "install", arg: dir });
    installHook?.(dir);
    if (installError) throw installError;
  },
  // Tests inject onProgress directly; the runtime sink is never reached.
  broadcastInstallProgress: () => undefined,
};

beforeEach(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), "lore-desktop-install-test-"));
  pluginsRoot = path.join(workDir, "plugins");
  appPath = path.join(workDir, "app");
  mkdirSync(pluginsRoot);
  mkdirSync(appPath);
  calls = [];
  installError = null;
  installHook = null;
  retireHook = null;
  picked = createPickedPaths();
  confirmInstall = vi.fn(async () => true);
  (lstatSync as unknown as ReturnType<typeof vi.fn>).mockClear();
  (renameSyncMock as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    actualFs.renameSync
  );
  leftoverTempDirs = installTempDirs();
});

afterEach(() => {
  // No exit path may leave its extraction directory behind.
  expect(installTempDirs()).toEqual(leftoverTempDirs);
  rmSync(workDir, { recursive: true, force: true });
  vi.mocked(realpath.native).mockReset();
  vi.mocked(realpath).mockReset();
  vi.mocked(stat).mockReset();
});

function installTempDirs(): string[] {
  return readdirSync(os.tmpdir())
    .filter((name) => /^lore-desktop-plugin-(install|inspect)-/.test(name))
    .sort();
}

function deps(overrides: Partial<InstallDeps> = {}): InstallDeps {
  return {
    runtime,
    pluginsRoot,
    hostVersion: HOST_VERSION,
    getInstalled: () => null,
    pickedPaths: picked,
    forbiddenRoots: [],
    confirmInstall: confirmInstall as InstallDeps["confirmInstall"],
    ...overrides,
  };
}

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    name: "@acme/demo",
    version: "1.0.0",
    engines: { lore: ">=1.0.0" },
    plugin: { main: "index.js" },
    ...overrides,
  });
}

function zipBytes(build: (zip: yazl.ZipFile) => void): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  build(zip);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on("error", reject);
    zip.end();
  });
}

async function writeZip(
  name: string,
  files: Record<string, string>
): Promise<string> {
  const file = path.join(workDir, name);
  writeFileSync(
    file,
    await zipBytes((zip) => {
      for (const [entryName, content] of Object.entries(files)) {
        zip.addBuffer(Buffer.from(content), entryName);
      }
    })
  );
  picked.record(file);
  return file;
}

function validPluginZip(
  name = "demo.zip",
  overrides: Record<string, unknown> = {}
): Promise<string> {
  return writeZip(name, {
    "package.json": manifestJson(overrides),
    "index.js": "module.exports = {};",
  });
}

function destDir(): string {
  return path.join(realpathSync.native(pluginsRoot), "@acme", "demo");
}

function fingerprintOf(zipPath: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(zipPath)).digest("hex");
  } catch {
    return undefined;
  }
}

function pickerArgs(
  zipPath: string,
  extra: Partial<PluginMgmtInstallArgs> = {}
): PluginMgmtInstallArgs {
  const fingerprint = fingerprintOf(zipPath);
  // Stands in for a prior successful preview, which is what issues a digest.
  if (fingerprint && extra.fingerprint === undefined) {
    picked.issue(zipPath, fingerprint);
  }
  return {
    zipPath,
    origin: "picker",
    installId: "install-1",
    ...(fingerprint ? { fingerprint } : {}),
    ...extra,
  };
}

function dropArgs(
  zipPath: string,
  extra: Partial<PluginMgmtInstallArgs> = {}
): PluginMgmtInstallArgs {
  return { zipPath, origin: "drop", installId: "install-1", ...extra };
}

describe("installPluginFromZip", () => {
  it("rejects a manifest nested inside a folder", async () => {
    const zip = await writeZip("nested.zip", {
      "demo/package.json": manifestJson(),
      "demo/index.js": "module.exports = {};",
    });

    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      "The plugin manifest (package.json) must be at the root of the zip, not inside a folder"
    );
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("rejects a zip with no manifest at all", async () => {
    const zip = await writeZip("empty.zip", { "readme.md": "# nothing" });

    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      'The zip does not contain a plugin manifest (package.json with a "plugin" field) at its root'
    );
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("surfaces the manifest parse failure", async () => {
    const zip = await writeZip("bad-manifest.zip", {
      "package.json": JSON.stringify({
        name: "@acme/demo",
        version: "1.0.0",
        plugin: { main: "index.js" },
      }),
    });

    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      'package.json "engines.lore" is required'
    );
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("surfaces the engine validation failure", async () => {
    const zip = await validPluginZip("mismatch.zip", {
      engines: { lore: ">=9.0.0" },
    });

    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      'host version 1.3.0 does not satisfy engines.lore range ">=9.0.0"'
    );
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("installs into {plugins root}/@scope/name and reports installed", async () => {
    const zip = await validPluginZip();

    const result = await installPluginFromZip(pickerArgs(zip), deps());

    expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
    expect(readFileSync(path.join(destDir(), "index.js"), "utf8")).toBe(
      "module.exports = {};"
    );
    expect(calls).toEqual([{ kind: "install", arg: destDir() }]);
  });

  it.each([
    ["an older", "0.9.0"],
    ["the same", "1.0.0"],
  ])(
    "asks main's dialog before replacing %s installed version",
    async (_label, existingVersion) => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(existingDir, "old.txt"), "old");
      confirmInstall.mockResolvedValue(false);

      const result = await installPluginFromZip(
        pickerArgs(zip),
        deps({
          getInstalled: () => ({
            version: existingVersion,
            path: existingDir,
            source: "user",
          }),
        })
      );

      expect(confirmInstall).toHaveBeenCalledExactlyOnceWith({
        pluginId: "@acme/demo",
        version: "1.0.0",
        zipName: "demo.zip",
        existingVersion,
      });
      expect(result).toEqual({ status: "declined", pluginId: "@acme/demo" });
      expect(readdirSync(existingDir)).toEqual(["old.txt"]);
      expect(calls).toEqual([]);
      expect(picked.has(zip)).toBe(false);
    }
  );

  // A renderer flag is not an approval.
  it("ignores a renderer-sent confirmReplace", async () => {
    const zip = await validPluginZip();
    const existingDir = path.join(pluginsRoot, "@acme", "demo");
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(path.join(existingDir, "old.txt"), "old");
    confirmInstall.mockResolvedValue(false);

    const result = await installPluginFromZip(
      { ...pickerArgs(zip), confirmReplace: true },
      deps({
        getInstalled: () => ({
          version: "0.9.0",
          path: existingDir,
          source: "user",
        }),
      })
    );

    expect(result.status).toBe("declined");
    expect(readdirSync(existingDir)).toEqual(["old.txt"]);
  });

  it("treats a failing confirmation dialog as declined", async () => {
    const zip = await validPluginZip();
    const existingDir = path.join(pluginsRoot, "@acme", "demo");
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(path.join(existingDir, "old.txt"), "old");
    confirmInstall.mockRejectedValue(new Error("window gone"));

    const result = await installPluginFromZip(
      pickerArgs(zip),
      deps({
        getInstalled: () => ({
          version: "0.9.0",
          path: existingDir,
          source: "user",
        }),
      })
    );

    expect(result.status).toBe("declined");
    expect(readdirSync(existingDir)).toEqual(["old.txt"]);
  });

  it("does not ask for a new install from the picker", async () => {
    const zip = await validPluginZip();

    await installPluginFromZip(pickerArgs(zip), deps());

    expect(confirmInstall).not.toHaveBeenCalled();
  });

  it("retires then replaces the existing install once confirmed", async () => {
    const zip = await validPluginZip();
    const existingDir = path.join(pluginsRoot, "@acme", "demo");
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(path.join(existingDir, "old.txt"), "old");

    const result = await installPluginFromZip(
      pickerArgs(zip),
      deps({
        getInstalled: () => ({
          version: "0.9.0",
          path: existingDir,
          source: "user",
        }),
      })
    );

    expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
    expect(calls).toEqual([
      { kind: "retire", arg: "@acme/demo" },
      { kind: "install", arg: destDir() },
    ]);
    expect(existsSync(path.join(destDir(), "old.txt"))).toBe(false);
    expect(existsSync(path.join(destDir(), "package.json"))).toBe(true);
    expect(readdirSync(path.join(pluginsRoot, "@acme"))).toEqual(["demo"]);
  });

  // Their folders sit outside the plugins root, where a confirmed replace
  // would only fail; the refusal has to come before the prompt.
  describe.each([
    {
      source: "dev" as const,
      dir: () => path.join(workDir, "dev-src", "demo"),
      message:
        "@acme/demo is linked as a development folder; unlink it from the Plugins screen, then install the zip",
    },
    {
      source: "bundled" as const,
      dir: () => path.join(appPath, "resources", "plugins", "@acme", "demo"),
      message:
        "@acme/demo is bundled with the app and cannot be replaced by a zip; give the plugin a different id to install it",
    },
  ])("when the id is a $source plugin", ({ source, dir, message }) => {
    it.each(["picker", "drop"] as const)(
      "refuses a %s install without asking or touching it",
      async (origin) => {
        const zip = await validPluginZip();
        const existingDir = dir();
        mkdirSync(existingDir, { recursive: true });
        writeFileSync(path.join(existingDir, "old.txt"), "old");
        // A dev- or bundled-only setup may never have created the user root.
        rmSync(pluginsRoot, { recursive: true });

        await expect(
          installPluginFromZip(
            { ...pickerArgs(zip), origin },
            deps({
              getInstalled: () => ({
                version: "0.9.0",
                path: existingDir,
                source,
              }),
            })
          )
        ).rejects.toThrow(message);

        expect(calls).toEqual([]);
        expect(confirmInstall).not.toHaveBeenCalled();
        expect(readdirSync(existingDir)).toEqual(["old.txt"]);
        expect(existsSync(pluginsRoot)).toBe(false);
      }
    );
  });

  // The old copy is parked, not deleted, until the incoming one has proven it
  // loads.
  describe("stage-then-swap on confirmed replace", () => {
    it("restores and reloads the previous copy when the incoming one fails to activate", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(existingDir, "old.txt"), "old");
      let loads = 0;
      installHook = () => {
        loads += 1;
        if (loads === 1) throw new Error("incoming exploded");
      };

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({
            getInstalled: () => ({
              version: "0.9.0",
              path: existingDir,
              source: "user",
            }),
          })
        )
      ).rejects.toThrow("incoming exploded");

      expect(calls).toEqual([
        { kind: "retire", arg: "@acme/demo" },
        { kind: "install", arg: destDir() },
        { kind: "install", arg: destDir() },
      ]);
      expect(readdirSync(destDir())).toEqual(["old.txt"]);
      expect(readdirSync(path.join(pluginsRoot, "@acme"))).toEqual(["demo"]);
    });

    it("still surfaces the incoming error when the restored copy also fails to load", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(existingDir, "old.txt"), "old");
      let loads = 0;
      installHook = () => {
        loads += 1;
        throw new Error(loads === 1 ? "incoming exploded" : "restore exploded");
      };

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({
            getInstalled: () => ({
              version: "0.9.0",
              path: existingDir,
              source: "user",
            }),
          })
        )
      ).rejects.toThrow("incoming exploded");

      expect(readdirSync(destDir())).toEqual(["old.txt"]);
      expect(readdirSync(path.join(pluginsRoot, "@acme"))).toEqual(["demo"]);
      expect(electronLog.warn).toHaveBeenCalledWith(
        expect.stringContaining("restore exploded")
      );
    });

    // Double fault: the incoming copy fails to mount and the parked copy
    // cannot be renamed back. The parked copy must survive.
    it("keeps the previous copy on disk when the restore rename fails", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(existingDir, "old.txt"), "old");
      installError = new Error("incoming exploded");
      (
        renameSyncMock as unknown as ReturnType<typeof vi.fn>
      ).mockImplementation((from: string, to: string) => {
        if (/\.demo\.previous-/.test(from)) {
          throw new Error("rename refused");
        }
        return actualFs.renameSync(from, to);
      });

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({
            getInstalled: () => ({
              version: "0.9.0",
              path: existingDir,
              source: "user",
            }),
          })
        )
      ).rejects.toThrow("incoming exploded");

      const scopeEntries = readdirSync(path.join(pluginsRoot, "@acme"));
      const parked = scopeEntries.filter((n) => /^\.demo\.previous-/.test(n));
      expect(parked).toHaveLength(1);
      expect(readdirSync(path.join(pluginsRoot, "@acme", parked[0]))).toEqual([
        "old.txt",
      ]);
      expect(
        scopeEntries.filter((n) => n.startsWith(".demo.staging-"))
      ).toEqual([]);
      expect(electronLog.error).toHaveBeenCalledWith(
        expect.stringContaining("incoming exploded")
      );
      expect(electronLog.error).toHaveBeenCalledWith(
        expect.stringContaining("rename refused")
      );
      expect(calls).toEqual([
        { kind: "retire", arg: "@acme/demo" },
        { kind: "install", arg: destDir() },
      ]);
    });

    it("leaves no staging or previous directory behind when retire refuses", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(existingDir, "old.txt"), "old");
      retireHook = () => {
        throw new Error("teardown hung");
      };

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({
            getInstalled: () => ({
              version: "0.9.0",
              path: existingDir,
              source: "user",
            }),
          })
        )
      ).rejects.toThrow("teardown hung");

      expect(readdirSync(existingDir)).toEqual(["old.txt"]);
      expect(readdirSync(path.join(pluginsRoot, "@acme"))).toEqual(["demo"]);
    });

    it("still installs when the previous folder is already gone", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");

      const result = await installPluginFromZip(
        pickerArgs(zip),
        deps({
          getInstalled: () => ({
            version: "0.9.0",
            path: existingDir,
            source: "user",
          }),
        })
      );

      expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
      expect(existsSync(path.join(destDir(), "package.json"))).toBe(true);
      expect(readdirSync(path.join(pluginsRoot, "@acme"))).toEqual(["demo"]);
    });
  });

  // Replace deletes only the id-derived folder. A row that resolves anywhere
  // else is corruption: refuse before retiring so the running plugin and its
  // files are left exactly as they were.
  it.each([
    ["the plugins root itself", () => pluginsRoot],
    ["a parent of the plugins root", () => workDir],
    ["another plugin's folder", () => path.join(pluginsRoot, "@acme", "other")],
  ])(
    "refuses a confirmed replace when the installed path is %s",
    async (_label, bogusPath) => {
      const zip = await validPluginZip();
      const realDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(realDir, { recursive: true });
      writeFileSync(path.join(realDir, "old.txt"), "old");
      const otherDir = path.join(pluginsRoot, "@acme", "other");
      mkdirSync(otherDir, { recursive: true });
      writeFileSync(path.join(otherDir, "keep.txt"), "keep");

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({
            getInstalled: () => ({
              version: "0.9.0",
              path: bogusPath(),
              source: "user",
            }),
          })
        )
      ).rejects.toThrow("not in the plugin's own folder");

      expect(calls).toEqual([]);
      expect(readdirSync(realDir)).toEqual(["old.txt"]);
      expect(readdirSync(otherDir)).toEqual(["keep.txt"]);
      expect(existsSync(pluginsRoot)).toBe(true);
    }
  );

  // Caller-level coverage for resolveInsideDirectory's reconciliation,
  // exercised through the actual install/replace path. A true 8.3-style
  // mismatch can't be reproduced here (a real symlink alias would get
  // resolved away by the portable call, unlike a short name). rootReal is
  // mocked to a sibling path nothing backs on disk, so these assert only
  // the decision reached (retire/install calls), not file placement.
  it("still replaces when the plugins root's native call resolves to a different spelling than the installed plugin's own path", async () => {
    const zip = await validPluginZip();
    const realDir = path.join(pluginsRoot, "@acme", "demo");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(path.join(realDir, "old.txt"), "old");
    const actualFs = await vi.importActual<FsModule>("fs");
    const expandedPluginsRoot = `${pluginsRoot}-EXPANDED`;

    vi.mocked(realpath.native).mockImplementation((target, callback) => {
      if (target === pluginsRoot) {
        callback(null, expandedPluginsRoot);
        return;
      }
      actualFs.realpath.native(target as string, callback);
    });

    const result = await installPluginFromZip(
      pickerArgs(zip),
      deps({
        getInstalled: () => ({
          version: "0.9.0",
          path: realDir,
          source: "user",
        }),
      })
    );

    expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
    expect(calls).toEqual([
      { kind: "retire", arg: "@acme/demo" },
      { kind: "install", arg: path.join(expandedPluginsRoot, "@acme", "demo") },
    ]);
  });

  // Same mismatched root as above, but the registry row genuinely points
  // elsewhere — the mismatch tolerance must not also tolerate that.
  it("still refuses a corrupted row under the same mismatched root", async () => {
    const zip = await validPluginZip();
    const realDir = path.join(pluginsRoot, "@acme", "demo");
    const otherDir = path.join(pluginsRoot, "@acme", "other");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(path.join(realDir, "old.txt"), "old");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, "keep.txt"), "keep");
    const actualFs = await vi.importActual<FsModule>("fs");
    const expandedPluginsRoot = `${pluginsRoot}-EXPANDED`;

    vi.mocked(realpath.native).mockImplementation((target, callback) => {
      if (target === pluginsRoot) {
        callback(null, expandedPluginsRoot);
        return;
      }
      actualFs.realpath.native(target as string, callback);
    });

    await expect(
      installPluginFromZip(
        pickerArgs(zip),
        deps({
          getInstalled: () => ({
            version: "0.9.0",
            path: otherDir,
            source: "user",
          }),
        })
      )
    ).rejects.toThrow("not in the plugin's own folder");

    expect(calls).toEqual([]);
    expect(readdirSync(realDir)).toEqual(["old.txt"]);
    expect(readdirSync(otherDir)).toEqual(["keep.txt"]);
  });

  // retire() runs the plugin's own teardown code between validation and
  // deletion; a folder swapped in that window must not be followed.
  it("refuses a confirmed replace when the plugin folder changes during retire", async () => {
    const zip = await validPluginZip();
    const realDir = path.join(pluginsRoot, "@acme", "demo");
    const movedDir = path.join(pluginsRoot, "@acme", "demo-moved");
    const otherDir = path.join(pluginsRoot, "@acme", "other");
    mkdirSync(realDir, { recursive: true });
    writeFileSync(path.join(realDir, "old.txt"), "old");
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(path.join(otherDir, "keep.txt"), "keep");
    retireHook = () => {
      renameSync(realDir, movedDir);
      symlinkSync(otherDir, realDir);
    };

    await expect(
      installPluginFromZip(
        pickerArgs(zip),
        deps({
          getInstalled: () => ({
            version: "0.9.0",
            path: realDir,
            source: "user",
          }),
        })
      )
    ).rejects.toThrow("the plugin folder changed during removal");

    expect(calls).toEqual([{ kind: "retire", arg: "@acme/demo" }]);
    expect(lstatSync(realDir).isSymbolicLink()).toBe(true);
    expect(readdirSync(otherDir)).toEqual(["keep.txt"]);
    expect(readdirSync(movedDir)).toEqual(["old.txt"]);
    // No .staging-* / .previous-* residue from the aborted swap.
    expect(
      readdirSync(path.join(pluginsRoot, "@acme")).filter((n) =>
        n.startsWith(".")
      )
    ).toEqual([]);
  });

  // No registry row means nothing has validated what is on disk, so a fresh
  // install refuses an occupied destination instead of renaming over it,
  // merging into it, or deleting it.
  describe("unregistered folder at the destination", () => {
    const refusal = (): string =>
      `A folder for @acme/demo already exists at ${destDir()} but is not an installed plugin; remove it and try again`;

    it("refuses a fresh install when an unregistered folder already sits at the destination, leaving it untouched", async () => {
      const zip = await validPluginZip();
      mkdirSync(destDir(), { recursive: true });
      writeFileSync(path.join(destDir(), "stale.txt"), "stale");

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({ getInstalled: () => null })
        )
      ).rejects.toThrow(refusal());

      // Nothing merged in, nothing deleted.
      expect(readdirSync(destDir())).toEqual(["stale.txt"]);
      expect(calls).toEqual([]);
    });

    it("refuses a fresh install when a symlink sits at the destination", async () => {
      const zip = await validPluginZip();
      const elsewhere = path.join(workDir, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(path.join(elsewhere, "keep.txt"), "keep");
      mkdirSync(path.dirname(destDir()), { recursive: true });
      symlinkSync(elsewhere, destDir());

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({ getInstalled: () => null })
        )
      ).rejects.toThrow(refusal());

      expect(lstatSync(destDir()).isSymbolicLink()).toBe(true);
      expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
      expect(calls).toEqual([]);
    });

    it("surfaces an lstat failure at the destination instead of treating it as absent", async () => {
      const zip = await validPluginZip();
      // Scoped to the destination: validateZipPath lstats the zip first, and
      // that call must still reach the real implementation. Every lstatSync
      // call in this graph passes the path alone, so none loses an argument.
      (lstatSync as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        (target: string) => {
          if (target === destDir()) {
            throw Object.assign(new Error("EACCES: permission denied"), {
              code: "EACCES",
            });
          }
          return actualFs.lstatSync(target);
        }
      );

      try {
        await expect(
          installPluginFromZip(
            pickerArgs(zip),
            deps({ getInstalled: () => null })
          )
        ).rejects.toThrow(/EACCES/);
      } finally {
        // beforeEach only mockClear()s lstatSync, which keeps implementations.
        (lstatSync as unknown as ReturnType<typeof vi.fn>).mockImplementation(
          actualFs.lstatSync
        );
      }

      expect(existsSync(destDir())).toBe(false);
      expect(calls).toEqual([]);
    });
  });

  it("removes the destination when the runtime fails to install", async () => {
    const zip = await validPluginZip();
    installError = new Error("activation exploded");

    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      "activation exploded"
    );
    expect(existsSync(destDir())).toBe(false);
    // Only the (empty) scope directory may remain; no plugin content does.
    for (const scope of readdirSync(pluginsRoot)) {
      expect(readdirSync(path.join(pluginsRoot, scope))).toEqual([]);
    }
  });

  // The renderer realm is shared with plugin bundles, so a zipPath is only
  // trusted if main handed it out from the picker this session.
  describe("zipPath provenance", () => {
    it("refuses a path the picker never returned before touching the filesystem", async () => {
      const zip = await validPluginZip();
      const forged = path.join(workDir, "forged.zip");
      copyFileSync(zip, forged);
      (lstatSync as unknown as ReturnType<typeof vi.fn>).mockClear();

      await expect(
        installPluginFromZip(pickerArgs(forged), deps())
      ).rejects.toThrow("Invalid plugin zip path");

      expect(lstatSync).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("accepts a picker-returned path and consumes it on success", async () => {
      const zip = await validPluginZip();

      await expect(
        installPluginFromZip(pickerArgs(zip), deps())
      ).resolves.toEqual({ status: "installed", pluginId: "@acme/demo" });
      expect(picked.has(zip)).toBe(false);

      await expect(
        installPluginFromZip(pickerArgs(zip), deps())
      ).rejects.toThrow("Invalid plugin zip path");
    });

    it("consumes the path on a hard failure", async () => {
      const zip = await validPluginZip();
      installError = new Error("activation exploded");

      await expect(
        installPluginFromZip(pickerArgs(zip), deps())
      ).rejects.toThrow("activation exploded");
      expect(picked.has(zip)).toBe(false);
    });

    it("consumes the path when the user declines the replace", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      confirmInstall.mockResolvedValue(false);

      const result = await installPluginFromZip(
        pickerArgs(zip),
        deps({
          getInstalled: () => ({
            version: "0.9.0",
            path: existingDir,
            source: "user",
          }),
        })
      );

      expect(result.status).toBe("declined");
      expect(picked.has(zip)).toBe(false);
    });

    it("evicts the oldest picked path once the bound is reached", () => {
      const set = createPickedPaths(3);
      set.record("/a.zip");
      set.record("/b.zip");
      set.record("/c.zip");
      set.record("/d.zip");

      expect(set.has("/a.zip")).toBe(false);
      expect(set.has("/b.zip")).toBe(true);
      expect(set.has("/d.zip")).toBe(true);
      set.record("/b.zip");
      set.record("/e.zip");
      expect(set.has("/b.zip")).toBe(true);
      expect(set.has("/c.zip")).toBe(false);
    });
  });

  // A dropped zip was never handed out by the picker, so it skips the
  // allow-list; main's own confirmation is the approval, and every other check
  // still applies.
  describe("drop origin", () => {
    // Copies a picker-recorded zip to a path the allow-list has never seen.
    async function unpickedZip(name = "dropped.zip"): Promise<string> {
      const source = await validPluginZip();
      const target = path.join(workDir, name);
      copyFileSync(source, target);
      expect(picked.has(target)).toBe(false);
      return target;
    }

    it("installs a zip the picker never returned once main's dialog approves it", async () => {
      const zip = await unpickedZip();

      const result = await installPluginFromZip(dropArgs(zip), deps());

      expect(confirmInstall).toHaveBeenCalledExactlyOnceWith({
        pluginId: "@acme/demo",
        version: "1.0.0",
        zipName: "dropped.zip",
      });
      expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
      expect(readFileSync(path.join(destDir(), "index.js"), "utf8")).toBe(
        "module.exports = {};"
      );
      expect(calls).toEqual([{ kind: "install", arg: destDir() }]);
    });

    // Claiming "drop" must not skip consent.
    it("installs nothing when the user declines", async () => {
      const zip = await unpickedZip();
      confirmInstall.mockResolvedValue(false);

      const result = await installPluginFromZip(dropArgs(zip), deps());

      expect(result).toEqual({ status: "declined", pluginId: "@acme/demo" });
      expect(calls).toEqual([]);
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("asks only after validating, so a bad zip never reaches the dialog", async () => {
      await expect(
        installPluginFromZip(dropArgs("dropped.zip"), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(confirmInstall).not.toHaveBeenCalled();
    });

    it("neither adds the path to the allow-list nor consumes anything", async () => {
      const zip = await unpickedZip();
      const pickedBefore = await validPluginZip("still-picked.zip");

      await installPluginFromZip(dropArgs(zip), deps());

      expect(picked.has(zip)).toBe(false);
      expect(picked.has(pickedBefore)).toBe(true);
    });

    it("rejects a symlink pointing at a valid zip", async () => {
      const zip = await unpickedZip();
      const link = path.join(workDir, "dropped-link.zip");
      symlinkSync(zip, link);

      await expect(
        installPluginFromZip(dropArgs(link), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a relative path", async () => {
      await expect(
        installPluginFromZip(dropArgs("dropped.zip"), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a path that is not a .zip", async () => {
      const zip = await unpickedZip();
      const renamed = path.join(workDir, "dropped.txt");
      copyFileSync(zip, renamed);

      await expect(
        installPluginFromZip(dropArgs(renamed), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a zip under a forbidden root", async () => {
      const resources = path.join(workDir, "resources");
      mkdirSync(resources);
      const zip = await unpickedZip();
      const inside = path.join(resources, "dropped.zip");
      copyFileSync(zip, inside);

      await expect(
        installPluginFromZip(
          dropArgs(inside),
          deps({ forbiddenRoots: [resources] })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a zip that lives inside the plugins root", async () => {
      const zip = await unpickedZip();
      const inside = path.join(pluginsRoot, "dropped.zip");
      copyFileSync(zip, inside);

      await expect(
        installPluginFromZip(dropArgs(inside), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual(["dropped.zip"]);
    });

    it("rejects a zip larger than the unpack cap", async () => {
      const zip = await unpickedZip();

      await expect(
        installPluginFromZip(
          dropArgs(zip),
          deps({ limits: { maxTotalBytes: 16, maxEntries: 5000 } })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a path that does not exist", async () => {
      await expect(
        installPluginFromZip(
          dropArgs(path.join(workDir, "missing.zip")),
          deps()
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("asks once, naming both versions, when the drop replaces an install", async () => {
      const zip = await unpickedZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      writeFileSync(path.join(existingDir, "old.txt"), "old");

      const result = await installPluginFromZip(
        dropArgs(zip),
        deps({
          getInstalled: () => ({
            version: "0.9.0",
            path: existingDir,
            source: "user",
          }),
        })
      );

      expect(confirmInstall).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ existingVersion: "0.9.0" })
      );
      expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
      expect(existsSync(path.join(destDir(), "old.txt"))).toBe(false);
      expect(existsSync(path.join(destDir(), "package.json"))).toBe(true);
    });
  });

  describe("progress", () => {
    let events: PluginMgmtInstallProgressPayload[];
    let sink: (payload: PluginMgmtInstallProgressPayload) => void;

    beforeEach(() => {
      events = [];
      sink = (payload) => events.push(payload);
    });

    const phases = () => events.map((e) => e.phase);
    const collapsed = () =>
      phases().filter((phase, i, all) => i === 0 || phase !== all[i - 1]);

    it("walks every phase in order on a fresh install", async () => {
      const zip = await validPluginZip();

      await installPluginFromZip(pickerArgs(zip), deps({ onProgress: sink }));

      expect(collapsed()).toEqual([
        "validating",
        "extracting",
        "checking",
        "installing",
        "activating",
        "done",
      ]);
      expect(events.every((e) => e.installId === "install-1")).toBe(true);
      expect(events.filter((e) => e.message !== undefined)).toEqual([]);
    });

    it("reports extraction percentages in 0..100, non-decreasing, ending at 100", async () => {
      const zip = await validPluginZip();

      await installPluginFromZip(pickerArgs(zip), deps({ onProgress: sink }));

      const percents = events
        .filter((e) => e.phase === "extracting" && e.percent !== undefined)
        .map((e) => e.percent as number);
      expect(percents.length).toBeGreaterThan(0);
      for (const [i, p] of percents.entries()) {
        expect(p).toBeGreaterThanOrEqual(0);
        expect(p).toBeLessThanOrEqual(100);
        if (i > 0) expect(p).toBeGreaterThanOrEqual(percents[i - 1]);
      }
      expect(percents[percents.length - 1]).toBe(100);
      expect(
        events.filter(
          (e) => e.phase !== "extracting" && e.percent !== undefined
        )
      ).toEqual([]);
    });

    it("ends with failed carrying the bare message when activation throws", async () => {
      const zip = await validPluginZip();
      installError = new Error("activation exploded");

      await expect(
        installPluginFromZip(pickerArgs(zip), deps({ onProgress: sink }))
      ).rejects.toThrow("activation exploded");

      expect(phases()).not.toContain("done");
      expect(events[events.length - 1]).toEqual({
        installId: "install-1",
        phase: "failed",
        message: "activation exploded",
      });
    });

    // The second entry's headers under-declare its size, so the first entry
    // streams fine and the second fails mid-write.
    it("ends with failed and leaves no temp dir when extraction fails part-way", async () => {
      const bytes = await zipBytes((zip) => {
        zip.addBuffer(Buffer.from(manifestJson()), "package.json");
        zip.addBuffer(Buffer.alloc(4096, 0x61), "liar.js");
      });
      const localSig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
      const centralSig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
      const secondLocal = bytes.indexOf(localSig, bytes.indexOf(localSig) + 4);
      const secondCentral = bytes.indexOf(
        centralSig,
        bytes.indexOf(centralSig) + 4
      );
      expect(secondLocal).toBeGreaterThan(0);
      expect(secondCentral).toBeGreaterThan(secondLocal);
      bytes.writeUInt32LE(100, secondLocal + 22);
      bytes.writeUInt32LE(100, secondCentral + 24);
      const zip = path.join(workDir, "liar.zip");
      writeFileSync(zip, bytes);
      picked.record(zip);

      await expect(
        installPluginFromZip(pickerArgs(zip), deps({ onProgress: sink }))
      ).rejects.toThrow("Plugin zip is too large to unpack");

      const percents = events
        .filter((e) => e.phase === "extracting" && e.percent !== undefined)
        .map((e) => e.percent as number);
      expect(percents).toHaveLength(1);
      expect(percents[0]).toBeLessThan(100);
      expect(phases()).not.toContain("checking");
      expect(phases()).not.toContain("done");
      expect(events[events.length - 1]).toEqual({
        installId: "install-1",
        phase: "failed",
        message: expect.stringContaining("too large to unpack") as string,
      });
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("emits validating then failed when the path is refused", async () => {
      await expect(
        installPluginFromZip(
          pickerArgs(path.join(workDir, "never-picked.zip"), {
            fingerprint: "0".repeat(64),
          }),
          deps({ onProgress: sink })
        )
      ).rejects.toThrow("Invalid plugin zip path");

      expect(events).toEqual([
        { installId: "install-1", phase: "validating" },
        {
          installId: "install-1",
          phase: "failed",
          message: "Invalid plugin zip path",
        },
      ]);
    });

    it("emits nothing when the args fail to parse", async () => {
      await expect(
        installPluginFromZip(
          { zipPath: "/x.zip", origin: "picker" },
          deps({ onProgress: sink })
        )
      ).rejects.toThrow("Invalid plugin zip path");

      expect(events).toEqual([]);
    });

    it("stops after checking when the user declines", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });
      confirmInstall.mockResolvedValue(false);

      const result = await installPluginFromZip(
        pickerArgs(zip),
        deps({
          onProgress: sink,
          getInstalled: () => ({
            version: "0.9.0",
            path: existingDir,
            source: "user",
          }),
        })
      );

      expect(result.status).toBe("declined");
      expect(collapsed()).toEqual([
        "validating",
        "extracting",
        "checking",
        "done",
      ]);
    });

    it("walks every phase on a confirmed replace", async () => {
      const zip = await validPluginZip();
      const existingDir = path.join(pluginsRoot, "@acme", "demo");
      mkdirSync(existingDir, { recursive: true });

      await installPluginFromZip(
        pickerArgs(zip),
        deps({
          onProgress: sink,
          getInstalled: () => ({
            version: "0.9.0",
            path: existingDir,
            source: "user",
          }),
        })
      );

      expect(collapsed()).toEqual([
        "validating",
        "extracting",
        "checking",
        "installing",
        "activating",
        "done",
      ]);
    });

    it("still installs when the sink throws", async () => {
      const zip = await validPluginZip();

      const result = await installPluginFromZip(
        pickerArgs(zip),
        deps({
          onProgress: () => {
            throw new Error("sink exploded");
          },
        })
      );

      expect(result).toEqual({ status: "installed", pluginId: "@acme/demo" });
      expect(existsSync(path.join(destDir(), "package.json"))).toBe(true);
      expect(electronLog.warn).toHaveBeenCalledWith(
        expect.stringContaining("sink exploded")
      );
    });
  });

  // Shape failures are refused before the path is even looked at: no lstat,
  // no extraction directory, and the picker allow-list is left alone.
  describe("install args shape", () => {
    async function expectRejectedBeforeFs(args: unknown): Promise<void> {
      (lstatSync as unknown as ReturnType<typeof vi.fn>).mockClear();
      await expect(installPluginFromZip(args, deps())).rejects.toThrow(
        "Invalid plugin zip path"
      );
      expect(lstatSync).not.toHaveBeenCalled();
      expect(installTempDirs()).toEqual(leftoverTempDirs);
      expect(calls).toEqual([]);
    }

    it.each([
      ["a prototype-named origin", "toString"],
      ["an empty origin", ""],
      ["a numeric origin", 42],
      ["a missing origin", undefined],
    ])("rejects %s", async (_label, origin) => {
      const zip = await validPluginZip();

      await expectRejectedBeforeFs({ zipPath: zip, origin, installId: "x" });
      expect(picked.has(zip)).toBe(true);
    });

    it.each([
      ["a missing installId", undefined],
      ["a non-string installId", 7],
      ["an empty installId", ""],
      ["an installId containing NUL", "ins\0tall"],
      ["an over-long installId", "i".repeat(129)],
    ])("rejects %s", async (_label, installId) => {
      const zip = await validPluginZip();

      await expectRejectedBeforeFs({
        zipPath: zip,
        origin: "picker",
        installId,
      });
      expect(picked.has(zip)).toBe(true);
    });

    it.each([
      ["a non-object request", "not an object"],
      ["a null request", null],
      [
        "an array request",
        Object.assign(["x"], {
          zipPath: "/x.zip",
          origin: "picker",
          installId: "x",
        }),
      ],
      [
        "a class-instance request",
        new (class {
          zipPath = "/x.zip";
          origin = "picker";
          installId = "x";
        })(),
      ],
      [
        "a non-string zipPath",
        { zipPath: 1, origin: "picker", installId: "x" },
      ],
    ])("rejects %s", async (_label, args) => {
      await expectRejectedBeforeFs(args);
    });

    it("accepts a null-prototype request", async () => {
      const zip = await validPluginZip();
      const args = Object.assign(Object.create(null), pickerArgs(zip));

      await expect(installPluginFromZip(args, deps())).resolves.toEqual({
        status: "installed",
        pluginId: "@acme/demo",
      });
    });

    it("accepts the longest permitted installId", async () => {
      const zip = await validPluginZip();

      await expect(
        installPluginFromZip(
          pickerArgs(zip, { installId: "i".repeat(128) }),
          deps()
        )
      ).resolves.toEqual({ status: "installed", pluginId: "@acme/demo" });
    });
  });

  describe("zipPath validation", () => {
    it("rejects a relative path", async () => {
      await expect(
        installPluginFromZip(
          pickerArgs("demo.zip"),
          deps({
            pickedPaths: {
              ...picked,
              has: () => true,
            },
          })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a path that is not a .zip", async () => {
      const zip = await validPluginZip();
      const renamed = path.join(workDir, "demo.txt");
      copyFileSync(zip, renamed);
      picked.record(renamed);

      await expect(
        installPluginFromZip(pickerArgs(renamed), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a symlink pointing at a valid zip", async () => {
      const zip = await validPluginZip();
      const link = path.join(workDir, "link.zip");
      symlinkSync(zip, link);
      picked.record(link);

      await expect(
        installPluginFromZip(pickerArgs(link), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a zip that lives inside the plugins root", async () => {
      const zip = await validPluginZip();
      const inside = path.join(pluginsRoot, "demo.zip");
      copyFileSync(zip, inside);
      picked.record(inside);

      await expect(
        installPluginFromZip(pickerArgs(inside), deps())
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual(["demo.zip"]);
    });

    it("rejects a zip under a forbidden root", async () => {
      const bundle = path.join(workDir, "bundle");
      mkdirSync(bundle);
      const zip = await validPluginZip();
      const inside = path.join(bundle, "demo.zip");
      copyFileSync(zip, inside);
      picked.record(inside);

      await expect(
        installPluginFromZip(
          pickerArgs(inside),
          deps({ forbiddenRoots: [bundle] })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    // isPhysicallyInside's ancestor walk needs its target already resolved
    // (see its own comment); zipPath can still have an intermediate symlink
    // in it.
    it("rejects a zip reached through a directory symlink into a forbidden root", async () => {
      const bundle = path.join(workDir, "bundle");
      const nested = path.join(bundle, "nested");
      mkdirSync(nested, { recursive: true });
      const zip = await validPluginZip();
      copyFileSync(zip, path.join(nested, "demo.zip"));
      const link = path.join(workDir, "link");
      symlinkSync(nested, link);
      const inside = path.join(link, "demo.zip");
      picked.record(inside);

      await expect(
        installPluginFromZip(
          pickerArgs(inside),
          deps({ forbiddenRoots: [bundle] })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    // The forbidden root is configured under an alias (standing in for a
    // Windows short name) with no literal prefix shared with the zip's own
    // path: nothing to reconcile by spelling. stat is mocked only for the
    // alias; the zip's own path is real and unmocked.
    it("rejects a zip under a forbidden root configured under an alias with no shared spelling", async () => {
      const bundle = path.join(workDir, "bundle");
      mkdirSync(bundle);
      const zip = await validPluginZip();
      const inside = path.join(bundle, "demo.zip");
      copyFileSync(zip, inside);
      picked.record(inside);
      const bundleAlias = `${workDir}${path.sep}bundle-SHORT~1`;
      const actualFs = await vi.importActual<FsModule>("fs");
      const bundleStats = actualFs.statSync(bundle);

      vi.mocked(stat).mockImplementation((target, callback) => {
        if (target === bundleAlias) {
          callback(null, bundleStats);
          return;
        }
        actualFs.stat(target as string, callback);
      });

      await expect(
        installPluginFromZip(
          pickerArgs(inside),
          deps({ forbiddenRoots: [bundleAlias] })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    // A filesystem reporting no usable inode for a forbidden root can't
    // prove containment either way; isPhysicallyInside must fail closed
    // (refuse) rather than read the unproven result as confirmed-outside.
    it("rejects a zip under a forbidden root that reports no usable inode", async () => {
      const bundle = path.join(workDir, "bundle");
      mkdirSync(bundle);
      const zip = await validPluginZip();
      const inside = path.join(bundle, "demo.zip");
      copyFileSync(zip, inside);
      picked.record(inside);
      const actualFs = await vi.importActual<FsModule>("fs");
      const bundleStats = actualFs.statSync(bundle);

      vi.mocked(stat).mockImplementation((target, callback) => {
        if (target === bundle) {
          callback(null, { ...bundleStats, ino: 0 } as FsModuleNs.Stats);
          return;
        }
        actualFs.stat(target as string, callback);
      });

      await expect(
        installPluginFromZip(
          pickerArgs(inside),
          deps({ forbiddenRoots: [bundle] })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });

    it("rejects a zip larger than the unpack cap", async () => {
      const zip = await validPluginZip();

      await expect(
        installPluginFromZip(
          pickerArgs(zip),
          deps({ limits: { maxTotalBytes: 16, maxEntries: 5000 } })
        )
      ).rejects.toThrow("Invalid plugin zip path");
      expect(readdirSync(pluginsRoot)).toEqual([]);
    });
  });
});

describe("inspectPluginZip", () => {
  it("reports a valid zip's id and version without touching the plugins root", async () => {
    const zip = await validPluginZip();

    await expect(
      inspectPluginZip({ zipPath: zip, origin: "picker" }, deps())
    ).resolves.toEqual({
      status: "valid",
      pluginId: "@acme/demo",
      version: "1.0.0",
      fingerprint: fingerprintOf(zip),
    });
    expect(readdirSync(pluginsRoot)).toEqual([]);
    expect(calls).toEqual([]);
    expect(confirmInstall).not.toHaveBeenCalled();
  });

  it("reports the installed version a zip would replace", async () => {
    const zip = await validPluginZip();

    await expect(
      inspectPluginZip(
        { zipPath: zip, origin: "picker" },
        deps({
          getInstalled: () => ({
            version: "0.9.0",
            path: destDir(),
            source: "user",
          }),
        })
      )
    ).resolves.toMatchObject({ status: "valid", existingVersion: "0.9.0" });
  });

  it.each([
    [
      "a nested manifest",
      { "demo/package.json": manifestJson() },
      "must be at the root of the zip",
    ],
    ["no manifest", { "readme.md": "x" }, "does not contain a plugin manifest"],
    [
      "an unparsable manifest",
      {
        "package.json": JSON.stringify({
          name: "@acme/demo",
          version: "1.0.0",
          plugin: { main: "index.js" },
        }),
      },
      'package.json "engines.lore" is required',
    ],
    [
      "an engine mismatch",
      {
        "package.json": manifestJson({ engines: { lore: ">=9.0.0" } }),
        "index.js": "module.exports = {};",
      },
      "does not satisfy engines.lore range",
    ],
    [
      "an invalid plugin id",
      { "package.json": manifestJson({ name: "Not A Valid Id" }) },
      "",
    ],
  ])("flags %s as invalid", async (_label, files, message) => {
    const zip = await writeZip("bad.zip", files);

    const result = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps()
    );

    expect(result.status).toBe("invalid");
    expect(result).toMatchObject({ error: expect.stringContaining(message) });
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("flags a zip whose main entry is missing, in inspect and install", async () => {
    const zip = await writeZip("nomain.zip", {
      "package.json": manifestJson(),
    });

    const result = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps()
    );
    expect(result.status).toBe("invalid");
    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      /main entry/
    );
  });

  it("flags a zip whose renderer entry is missing, in inspect and install", async () => {
    const zip = await writeZip("norenderer.zip", {
      "package.json": manifestJson({
        plugin: { main: "index.js", renderer: "ui.js" },
      }),
      "index.js": "module.exports = {};",
    });

    const result = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps()
    );
    expect(result.status).toBe("invalid");
    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      /renderer entry/
    );
  });

  it("refuses a picker install whose correct digest was never issued by a preview", async () => {
    const zip = await validPluginZip();

    await expect(
      installPluginFromZip(
        {
          zipPath: zip,
          origin: "picker",
          installId: "install-1",
          fingerprint: fingerprintOf(zip),
        },
        deps()
      )
    ).rejects.toThrow("Invalid plugin zip path");
    expect(calls).toEqual([]);
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("installs after a preview issued the digest", async () => {
    const zip = await validPluginZip();
    const preview = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps()
    );
    if (preview.status !== "valid") throw new Error("expected valid");

    await expect(
      installPluginFromZip(
        {
          zipPath: zip,
          origin: "picker",
          installId: "install-1",
          fingerprint: preview.fingerprint,
        },
        deps()
      )
    ).resolves.toEqual({ status: "installed", pluginId: "@acme/demo" });
  });

  it("refuses a picker install that names no fingerprint", async () => {
    const zip = await validPluginZip();

    await expect(
      installPluginFromZip(
        { zipPath: zip, origin: "picker", installId: "install-1" },
        deps()
      )
    ).rejects.toThrow("Invalid plugin zip path");
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("refuses an archive rebuilt after it was previewed", async () => {
    const zip = await validPluginZip();
    const previewed = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps()
    );
    if (previewed.status !== "valid") throw new Error("expected valid");
    writeFileSync(
      zip,
      await zipBytes((z) => {
        z.addBuffer(
          Buffer.from(manifestJson({ version: "2.0.0" })),
          "package.json"
        );
        z.addBuffer(Buffer.from("module.exports = {};"), "index.js");
      })
    );

    await expect(
      installPluginFromZip(
        pickerArgs(zip, { fingerprint: previewed.fingerprint }),
        deps()
      )
    ).rejects.toThrow(/changed after it was previewed/);
    expect(calls).toEqual([]);
    expect(readdirSync(pluginsRoot)).toEqual([]);
  });

  it("flags a zip that is not an archive as invalid", async () => {
    const file = path.join(workDir, "junk.zip");
    writeFileSync(file, "not a zip");
    picked.record(file);

    const result = await inspectPluginZip(
      { zipPath: file, origin: "picker" },
      deps()
    );

    expect(result.status).toBe("invalid");
  });

  it("flags an id that is linked as a development folder", async () => {
    const zip = await validPluginZip();

    const result = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps({
        getInstalled: () => ({ version: "1.0.0", path: "/dev", source: "dev" }),
      })
    );

    expect(result).toMatchObject({
      status: "invalid",
      error: expect.stringContaining("linked as a development folder"),
    });
  });

  it("rejects with the vague path error for an unpicked picker path", async () => {
    const zip = await validPluginZip();
    picked.consume(zip);

    await expect(
      inspectPluginZip({ zipPath: zip, origin: "picker" }, deps())
    ).rejects.toThrow("Invalid plugin zip path");
  });

  it.each([
    ["a non-object", "x"],
    ["a relative path", { zipPath: "a.zip", origin: "drop" }],
    ["an unknown origin", { zipPath: "/a.zip", origin: "toString" }],
    ["a missing file", { zipPath: "/nope/missing.zip", origin: "drop" }],
  ])("rejects %s with the vague path error", async (_label, args) => {
    await expect(inspectPluginZip(args, deps())).rejects.toThrow(
      "Invalid plugin zip path"
    );
  });

  it("refuses a drop origin without reading the archive", async () => {
    const zip = await validPluginZip();
    const getInstalled = vi.fn(() => null);

    await expect(
      inspectPluginZip({ zipPath: zip, origin: "drop" }, deps({ getInstalled }))
    ).rejects.toThrow("Invalid plugin zip path");
    await expect(
      inspectPluginZip(
        { zipPath: path.join(workDir, "missing.zip"), origin: "drop" },
        deps({ getInstalled })
      )
    ).rejects.toThrow("Invalid plugin zip path");
    expect(getInstalled).not.toHaveBeenCalled();
    expect(installTempDirs()).toEqual(leftoverTempDirs);
  });

  it("does not consume the picked path, so install still succeeds", async () => {
    const zip = await validPluginZip();

    await inspectPluginZip({ zipPath: zip, origin: "picker" }, deps());
    expect(picked.has(zip)).toBe(true);

    await expect(
      installPluginFromZip(pickerArgs(zip), deps())
    ).resolves.toEqual({ status: "installed", pluginId: "@acme/demo" });
  });

  it("leaves no temp directory behind on success or failure", async () => {
    const good = await validPluginZip();
    const bad = await writeZip("bad.zip", { "readme.md": "x" });

    await inspectPluginZip({ zipPath: good, origin: "picker" }, deps());
    await inspectPluginZip({ zipPath: bad, origin: "picker" }, deps());

    expect(installTempDirs()).toEqual(leftoverTempDirs);
  });

  it("agrees with install: whatever inspect flags, install rejects", async () => {
    const zip = await validPluginZip("mismatch.zip", {
      engines: { lore: ">=9.0.0" },
    });

    const inspected = await inspectPluginZip(
      { zipPath: zip, origin: "picker" },
      deps()
    );

    expect(inspected.status).toBe("invalid");
    await expect(installPluginFromZip(pickerArgs(zip), deps())).rejects.toThrow(
      (inspected as { error: string }).error
    );
  });
});

describe("makeInstallDeps", () => {
  it("carries the registry row's source, so dev and bundled ids are refused", () => {
    vi.mocked(getById).mockReturnValueOnce({
      id: "@acme/demo",
      source: "dev",
      path: "/somewhere/demo",
      version: "0.9.0",
    } as ReturnType<typeof getById>);

    expect(
      makeInstallDeps(runtime, async () => false).getInstalled("@acme/demo")
    ).toEqual({
      version: "0.9.0",
      path: "/somewhere/demo",
      source: "dev",
    });
  });
});
