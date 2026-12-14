// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

const require = createRequire(__filename);

// electron-builder.config.cjs reads env at require time: it throws when
// BUILD_TYPE=nightly without LORE_REVISION_NUMBER, and picks the update
// channel from UPDATE_CHANNEL. Pin all three so the suite is deterministic
// regardless of what the calling shell already has set.
function loadConfig(env: Record<string, string | undefined> = {}) {
  for (const key of ["BUILD_TYPE", "LORE_REVISION_NUMBER", "UPDATE_CHANNEL"]) {
    delete process.env[key];
  }
  Object.assign(process.env, env);
  const path = require.resolve("../../electron-builder.config.cjs");
  delete require.cache[path];
  return require(path);
}

function pluginFilter(env?: Record<string, string | undefined>): string[] {
  const entry = loadConfig(env).extraResources.find(
    (r: { to: string }) => r.to === "plugins"
  );
  if (!entry) throw new Error("no extraResources entry targeting plugins/");
  return entry.filter;
}

function sdkPackageName(): string {
  return require("../../packages/plugin-sdk/package.json").name;
}

describe("electron-builder plugin packaging filter", () => {
  beforeEach(() => {
    loadConfig();
  });

  // The filter is the only thing keeping maps and compiled tests out of the
  // binary, and its failure mode is silent — nothing breaks, bytes just ship.
  it("excludes sourcemaps and compiled test files", () => {
    const filter = pluginFilter();
    expect(filter).toContain("!**/*.map");
    expect(filter).toContain("!**/__tests__/**");
  });

  it("still ships each plugin's manifest and dist output", () => {
    const filter = pluginFilter();
    expect(filter).toContain("**/package.json");
    expect(filter).toContain("**/dist/**");
    // Plugins screen reads README from the installed directory
    expect(filter).toContain("**/README.md");
  });

  // Split chunks live in dist/chunks/; a non-recursive pattern would drop them.
  it("ships dist/ recursively and excludes nothing that would drop a chunk", () => {
    const filter = pluginFilter();

    expect(filter).toContain("**/dist/**");
    expect(filter).not.toContain("**/dist/*");
    // Pinned as a set: a new exclusion is exactly how chunks would stop
    // shipping, and the only .map under dist/chunks/ is a sourcemap.
    expect(filter.filter((pattern: string) => pattern.startsWith("!"))).toEqual(
      ["!**/*.map", "!**/__tests__/**"]
    );
  });

  // A named-plugin exclusion silently stops matching if that plugin is renamed
  // or removed, leaving a filter entry that reads as protection but isn't.
  it("names no specific plugin", () => {
    for (const pattern of pluginFilter()) {
      expect(pattern).not.toMatch(/@lore\/|@urc\/|branch-explorer/);
    }
  });

  it("loads under a nightly build shell", () => {
    expect(() =>
      pluginFilter({ BUILD_TYPE: "nightly", LORE_REVISION_NUMBER: "1234" })
    ).not.toThrow();
  });
});

describe("electron-builder update feed", () => {
  it.each([
    ["stable", {}, "stable", "latest"],
    ["nightly", { UPDATE_CHANNEL: "nightly" }, "nightly", "nightly"],
  ])("publishes the %s channel to the public feed", (_, env, path, channel) => {
    expect(loadConfig(env).publish).toEqual({
      provider: "generic",
      url: `https://releases.lore.org/desktop/updates/${path}/`,
      channel,
    });
  });
});

// Signing is layered on by whoever distributes a build; hooks left here would
// run for everyone who builds from source.
describe("electron-builder signing", () => {
  it("configures no code signing or notarization", () => {
    const config = loadConfig();
    expect(config.win.signtoolOptions).toBeUndefined();
    expect(config.win.forceCodeSigning).toBeUndefined();
    expect(config.mac.notarize).toBeUndefined();
    expect(config.afterSign).toBeUndefined();
    expect(config.afterAllArtifactBuild).toBeUndefined();
  });
});

describe("electron-builder files pruning", () => {
  // Drops the ~31MB lorelib copy pnpm nests under our plugin SDK (the nested
  // @lore-vcs/sdk, not the top-level one the main process loads). A rename of
  // our SDK leaves the glob matching nothing and electron-builder never
  // complains, so derive the name instead of writing it out.
  it("prunes the nested @lore-vcs copy under the SDK's current name", () => {
    const sdkName = sdkPackageName();
    const entry = loadConfig().files.find((pattern: string) =>
      pattern.includes(`node_modules/${sdkName}/node_modules/`)
    );
    expect(entry).toBe(`!node_modules/${sdkName}/node_modules/@lore-vcs/**`);
  });

  // esbuild is a runtime dependency of the plugin SDK for `lore-plugin build`
  // and would otherwise ride into the app as a prod node_module (~10MB with
  // its platform binary) that nothing in the app runs; cliOnlyDeps.cjs finds
  // both. node-addon-api is only compiled into better-sqlite3's binary.
  // electron-builder applies `files` in order, so a negation only prunes what
  // an earlier positive pattern pulled in.
  it.each([
    /^!\*\*\/node_modules\/esbuild\/\*\*$/,
    /^!\*\*\/node_modules\/@esbuild\/[^/]+\/\*\*$/,
    /^!\*\*\/node_modules\/node-addon-api\/\*\*$/,
  ])("excludes %s from the bundle, after the inclusions", (negation) => {
    const files: string[] = loadConfig().files;
    const lastInclusion = files.reduce(
      (last, pattern, index) => (pattern.startsWith("!") ? last : index),
      -1
    );
    expect(
      files.findIndex((pattern) => negation.test(pattern))
    ).toBeGreaterThan(lastInclusion);
  });
});

describe("electron-builder legal documents", () => {
  // NOTICE.md says the MIT text is in the LICENSE file of the installation,
  // so the two have to ship together, from files that exist.
  it.each(["NOTICE.md", "LICENSE"])(
    "ships %s from the repository root",
    (name) => {
      const entry = loadConfig().extraResources.find(
        (r: { to: string }) => r.to === name
      );
      expect(entry).toEqual({ from: name, to: name });
      expect(existsSync(path.join(__dirname, "../..", name))).toBe(true);
    }
  );

  // Electron's own license files sit next to the executable on Windows and
  // Linux, so the project license and THIRD_PARTY_LICENSES.txt have to be
  // there as well.
  it.each(["win", "linux"])(
    "puts the project license and third-party notices next to the %s executable",
    (platform) => {
      expect(loadConfig()[platform].extraFiles).toEqual([
        { from: "LICENSE", to: "LICENSE" },
        {
          from: "resources/THIRD_PARTY_LICENSES.txt",
          to: "THIRD_PARTY_LICENSES.txt",
        },
      ]);
    }
  );
});

// Nothing else fails when these go missing: the build passes and the app ships
// with Electron's default fuses and no license or docs checks.
describe("electron-builder hardening", () => {
  it("flips the fuses, with asar integrity only where Electron checks it", () => {
    expect(loadConfig().electronFuses).toEqual({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: process.platform !== "linux",
      onlyLoadAppFromAsar: true,
      resetAdHocDarwinSignature: true,
    });
  });

  it("registers the afterPack hook", () => {
    expect(loadConfig().afterPack).toBe("scripts/afterPack.js");
  });

  // electron-builder does not find this config file name on its own.
  it("loads the config in every packaging script", () => {
    const { scripts } = require("../../package.json") as {
      scripts: Record<string, string>;
    };
    const packaging = Object.entries(scripts).filter(([, command]) =>
      command.includes("electron-builder")
    );
    expect(packaging.length).toBeGreaterThan(0);
    for (const [name, command] of packaging) {
      expect(command, name).toContain("--config electron-builder.config.cjs");
    }
  });
});
