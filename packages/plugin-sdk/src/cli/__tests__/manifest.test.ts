// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import semver from "semver";
import { describe, expect, it } from "vitest";

import { ALLOWED_PLUGIN_FIELDS } from "../../manifest/parseManifest";
import {
  generateGitignore,
  generatePackageJson,
  generatePnpmWorkspace,
  generateReadme,
  generateTsconfig,
  generateWorkspaceTsconfig,
  PUBLISHED_EDS_RANGE,
  PUBLISHED_SDK_RANGE,
} from "../manifest";
import { validatePluginId } from "../pluginName";
import { SHAPES } from "../templates";

import type { PluginShape } from "../templates";

const SDK_PACKAGE_NAME = "@lore-vcs/desktop-plugins-sdk";

const PLUGIN_ID = "@acme/my-plugin";

// Stands in for the host's user plugins directory, which the CLI resolves and
// passes in rather than this module deriving it.
const PLUGINS_DIR = "/home/someone/.urc/plugins";

interface GeneratedManifest {
  name: string;
  version: string;
  engines: Record<string, unknown>;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  plugin: Record<string, unknown>;
}

function emit(
  hasSlot: boolean,
  sdkDependency = "workspace:^",
  inWorkspace = true
): string {
  return generatePackageJson({
    pluginId: PLUGIN_ID,
    hasSlot,
    sdkDependency,
    inWorkspace,
  });
}

function parsed(
  hasSlot: boolean,
  sdkDependency?: string,
  inWorkspace?: boolean
): GeneratedManifest {
  return JSON.parse(
    emit(hasSlot, sdkDependency, inWorkspace)
  ) as GeneratedManifest;
}

function devDeps(shape: PluginShape): Record<string, string> | undefined {
  return parsed(shape !== "backend only", undefined, false).devDependencies;
}

function readme(shape: PluginShape, inWorkspace: boolean): string {
  return generateReadme({
    pluginId: PLUGIN_ID,
    shape,
    slotTag: "toolbar.main",
    inWorkspace,
    pluginsDir: PLUGINS_DIR,
  });
}

const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../.."
);

const REPO_ROOT_PACKAGE_JSON = resolve(REPO_ROOT, "package.json");

const hostVersion = (
  JSON.parse(readFileSync(REPO_ROOT_PACKAGE_JSON, "utf8")) as {
    version: string;
  }
).version;

// Mirrors manifestParser.isUnsafeRelativePath, which is what turns a bad
// plugin.main into an unsafe-main rejection at load time.
function isSafeRelativePath(p: string): boolean {
  return !isAbsolute(p) && !p.split(/[\\/]/).includes("..");
}

describe("generatePackageJson", () => {
  it.each(SHAPES)(
    "emits parseable JSON ending in a newline for %s",
    (shape) => {
      const out = emit(shape !== "backend only");
      expect(out.endsWith("\n")).toBe(true);
      expect(() => JSON.parse(out)).not.toThrow();
    }
  );

  it("declares a non-empty engines.lore", () => {
    const { engines } = parsed(true);
    expect(typeof engines.lore).toBe("string");
    expect(engines.lore as string).not.toBe("");
  });

  it("does not declare the legacy engines.urc", () => {
    expect("urc" in parsed(true).engines).toBe(false);
  });

  // packages/plugins/ is scanned for engine drift; the templates are not, so a
  // host major bump would otherwise make every new scaffold unloadable silently.
  // beforePack stamps nightlies as `<pkg.version>-nightly.<revision>`, so both
  // forms must land inside the range the scaffold emits.
  it("declares an engines.lore range that admits the current host version", () => {
    const range = parsed(true).engines.lore as string;
    expect(semver.validRange(range)).not.toBeNull();

    for (const version of [hostVersion, `${hostVersion}-nightly.1`]) {
      expect(
        semver.satisfies(version, range, { includePrerelease: true })
      ).toBe(true);
    }
  });

  it.each(SHAPES)("emits only host-allowed plugin fields for %s", (shape) => {
    const { plugin } = parsed(shape !== "backend only");
    const unknownFields = Object.keys(plugin).filter(
      (key) => !(ALLOWED_PLUGIN_FIELDS as readonly string[]).includes(key)
    );
    expect(unknownFields).toEqual([]);
  });

  it("points plugin.main at the compiled main entry", () => {
    expect(parsed(false).plugin.main).toBe("dist/main.js");
    expect(parsed(true).plugin.main).toBe("dist/main.js");
  });

  it("emits plugin.renderer only for slot shapes", () => {
    expect(parsed(true).plugin.renderer).toBe("dist/renderer.js");
    expect("renderer" in parsed(false).plugin).toBe(false);
  });

  it("requests no access grants", () => {
    expect(parsed(true).plugin.access).toEqual([]);
  });

  it("emits entry paths the host will not reject as unsafe", () => {
    const { plugin } = parsed(true);
    expect(isSafeRelativePath(plugin.main as string)).toBe(true);
    expect(isSafeRelativePath(plugin.renderer as string)).toBe(true);
  });

  it("emits a name the CLI's own validator accepts", () => {
    expect(validatePluginId(parsed(true).name).ok).toBe(true);
  });

  it.each(["workspace:^", PUBLISHED_SDK_RANGE])(
    "passes the %s SDK range through verbatim",
    (sdkDependency) => {
      expect(
        parsed(true, sdkDependency).devDependencies?.[SDK_PACKAGE_NAME]
      ).toBe(sdkDependency);
    }
  );

  // The host supplies the SDK at runtime and the zip ships no node_modules, so
  // a runtime dependency would claim a copy that is never installed.
  it.each([true, false])(
    "lists the SDK as a devDependency only, in-workspace %s",
    (inWorkspace) => {
      for (const hasSlot of [true, false]) {
        const manifest = parsed(hasSlot, PUBLISHED_SDK_RANGE, inWorkspace);

        expect(manifest.devDependencies?.[SDK_PACKAGE_NAME]).toBe(
          PUBLISHED_SDK_RANGE
        );
        expect("dependencies" in manifest).toBe(false);
      }
    }
  );

  // `package`, not `pack`: `pnpm pack` is a pnpm built-in and takes precedence
  // over a script of that name, so `pnpm pack` would tarball the plugin instead.
  it("wires build, dev and package scripts to the CLI out of tree", () => {
    expect(parsed(true, PUBLISHED_SDK_RANGE, false).scripts).toEqual({
      build: "lore-plugin build",
      dev: "lore-plugin dev",
      package: "lore-plugin build && lore-plugin pack",
    });
  });

  // In-workspace plugins are built by the repo's `pnpm build:plugins`, with
  // the host's options; a `lore-plugin build` script would be a second,
  // differently-configured build path for the same plugin.
  it("declares no scripts in-workspace", () => {
    expect("scripts" in parsed(true, undefined, true)).toBe(false);
    expect("scripts" in parsed(false, undefined, true)).toBe(false);
  });

  // Nothing pins the out-of-tree manifest's bytes the way the in-workspace
  // literals below do, so the key order is asserted instead: scripts belong
  // with the dependency blocks, after what they run against.
  it("emits scripts after engines and before devDependencies", () => {
    const keys = Object.keys(parsed(true, PUBLISHED_SDK_RANGE, false));

    expect(keys.slice(keys.indexOf("engines"))).toEqual([
      "engines",
      "scripts",
      "peerDependencies",
      "devDependencies",
      "plugin",
    ]);
  });
});

// Out of tree nothing else supplies the toolchain `lore-plugin build` needs:
// tsc for the type-check, react's types for the JSX in a slot shape.
describe("generatePackageJson devDependencies", () => {
  it.each(SHAPES)("pins tsc and node types out of tree for %s", (shape) => {
    const dev = devDeps(shape);

    expect(dev?.typescript).toBe("^5.8.3");
    expect(dev?.["@types/node"]).toBe("^22.0.0");
  });

  // Only the slot shapes emit .tsx, and the backend-only shape has no JSX to
  // check.
  it.each(SHAPES)("supplies react's types only for a slot in %s", (shape) => {
    const hasSlot = shape !== "backend only";
    const dev = devDeps(shape);

    expect(dev?.["@types/react"]).toBe(hasSlot ? "^19.2.7" : undefined);
    expect(dev?.react).toBe(hasSlot ? "^19.2.0" : undefined);
  });

  // Only a slot shape has a renderer tier that can import EDS.
  it.each(SHAPES)("supplies EDS's types only for a slot in %s", (shape) => {
    const hasSlot = shape !== "backend only";

    expect(devDeps(shape)?.["@epicgames/eds-react"]).toBe(
      hasSlot ? PUBLISHED_EDS_RANGE : undefined
    );
  });

  it.each(SHAPES)("declares EDS as a peer only for a slot in %s", (shape) => {
    const hasSlot = shape !== "backend only";
    const { peerDependencies } = parsed(hasSlot, undefined, false);

    expect(peerDependencies).toEqual(
      hasSlot ? { "@epicgames/eds-react": PUBLISHED_EDS_RANGE } : undefined
    );
  });

  // The host supplies react at runtime and the bundler externalises it, so a
  // runtime dependency would be a second copy nothing loads.
  it.each(SHAPES)("keeps react out of dependencies for %s", (shape) => {
    const { dependencies } = parsed(shape !== "backend only", undefined, false);

    expect(dependencies?.react).toBeUndefined();
  });

  it.each(SHAPES)("emits the block in sorted key order for %s", (shape) => {
    const keys = Object.keys(devDeps(shape) ?? {});

    expect(keys.length).toBeGreaterThan(0);
    expect(keys).toEqual([...keys].sort());
  });

  // In-workspace the repo root's toolchain compiles the plugin; a local
  // typescript or react would be a second, drifting copy.
  it.each(SHAPES)("declares only the SDK in-workspace for %s", (shape) => {
    const manifest = parsed(shape !== "backend only", undefined, true);

    expect(manifest.devDependencies).toEqual({
      [SDK_PACKAGE_NAME]: "workspace:^",
    });
    expect(manifest.peerDependencies).toBeUndefined();
  });
});

// The host is what supplies EDS to a plugin at runtime, so a scaffold must ask
// for the same EDS the host ships.
describe("PUBLISHED_EDS_RANGE", () => {
  it("matches the host's own EDS range", () => {
    const { devDependencies } = JSON.parse(
      readFileSync(REPO_ROOT_PACKAGE_JSON, "utf8")
    ) as { devDependencies: Record<string, string> };

    expect(PUBLISHED_EDS_RANGE).toBe(devDependencies["@epicgames/eds-react"]);
  });
});

// A scaffold outside the workspace installs the SDK from the registry, so the
// range has to admit the version this very package publishes as — and a caret
// on a release does not admit a prerelease, which is how ^0.1.0 missed
// 0.1.0-rc.1.
describe("PUBLISHED_SDK_RANGE", () => {
  const sdkVersion = (
    JSON.parse(
      readFileSync(
        resolve(REPO_ROOT, "packages/plugin-sdk/package.json"),
        "utf8"
      )
    ) as { version: string }
  ).version;

  it("is a caret range on the SDK's own version", () => {
    expect(PUBLISHED_SDK_RANGE).toBe(`^${sdkVersion}`);
  });

  it("admits the SDK's own version", () => {
    expect(semver.satisfies(sdkVersion, PUBLISHED_SDK_RANGE)).toBe(true);
  });
});

// The `pnpm` field in package.json is no longer read (pnpm 10 warns, pnpm 12
// still exits 1), so the approval has to be the file `pnpm approve-builds`
// itself writes; pnpm 10.30 and 12.6 both honour this form.
describe("generatePnpmWorkspace", () => {
  it("allows esbuild's install script and nothing else", () => {
    expect(generatePnpmWorkspace()).toBe("allowBuilds:\n  esbuild: true\n");
  });
});

describe("generateGitignore", () => {
  it("ignores build output and staging directories", () => {
    expect(generateGitignore()).toBe("node_modules/\ndist/\n.dist-*/\n");
  });
});

describe("generateTsconfig", () => {
  interface GeneratedTsconfig {
    compilerOptions: Record<string, unknown>;
    include: string[];
    exclude: string[];
  }

  function withoutComments(): string {
    return generateTsconfig()
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
  }

  function config(): GeneratedTsconfig {
    return JSON.parse(withoutComments()) as GeneratedTsconfig;
  }

  it("is parseable once its comment lines are stripped", () => {
    expect(() => JSON.parse(withoutComments())).not.toThrow();
  });

  // esbuild does the emit, so this config only ever type-checks. Bundler
  // resolution is the part that matters: "Node" cannot resolve the SDK's
  // exports-only subpaths or @epicgames/eds-react/icons/*.
  it("type-checks without emitting", () => {
    const { compilerOptions } = config();

    expect(compilerOptions.module).toBe("ESNext");
    expect(compilerOptions.moduleResolution).toBe("bundler");
    expect(compilerOptions.noEmit).toBe(true);
    expect(compilerOptions.jsx).toBe("react-jsx");
    expect(compilerOptions.types).toEqual(["node"]);
    expect(compilerOptions.lib).toEqual(["ES2022", "DOM"]);
  });

  // The check has to cover the renderer tier, which is all .tsx — excluding it
  // would make the build pass on a plugin that cannot render.
  it("checks every tier, minus build output and tests", () => {
    const { include, exclude } = config();

    expect(include).toEqual(["src/**/*"]);
    expect(exclude).not.toContain("src/**/*.tsx");
    for (const entry of ["dist", "node_modules", "**/__tests__"]) {
      expect(exclude).toContain(entry);
    }
  });
});

const IN_WORKSPACE_PACKAGE_JSON_WITH_SLOT = `{
  "name": "@acme/my-plugin",
  "version": "0.1.0",
  "description": "Lore Desktop plugin: @acme/my-plugin",
  "private": true,
  "engines": {
    "lore": ">=0.9.0-0 <1.0.0"
  },
  "devDependencies": {
    "@lore-vcs/desktop-plugins-sdk": "workspace:^"
  },
  "plugin": {
    "main": "dist/main.js",
    "renderer": "dist/renderer.js",
    "access": []
  }
}
`;

const IN_WORKSPACE_PACKAGE_JSON_NO_SLOT = `{
  "name": "@acme/my-plugin",
  "version": "0.1.0",
  "description": "Lore Desktop plugin: @acme/my-plugin",
  "private": true,
  "engines": {
    "lore": ">=0.9.0-0 <1.0.0"
  },
  "devDependencies": {
    "@lore-vcs/desktop-plugins-sdk": "workspace:^"
  },
  "plugin": {
    "main": "dist/main.js",
    "access": []
  }
}
`;

// The in-workspace package.json must not move: in-tree plugins depend on the
// workspace SDK and take their toolchain from the repository, so the
// out-of-tree devDependencies and scripts stay out of it.
describe("generateWorkspaceTsconfig", () => {
  it("only extends the shared base", () => {
    const withoutComments = generateWorkspaceTsconfig(
      "../../tsconfig.base.json"
    )
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");

    expect(JSON.parse(withoutComments)).toEqual({
      extends: "../../tsconfig.base.json",
    });
  });
});

describe("in-workspace package.json is byte-identical", () => {
  it("emits the slot package.json verbatim", () => {
    expect(emit(true)).toBe(IN_WORKSPACE_PACKAGE_JSON_WITH_SLOT);
  });

  it("emits the backend-only package.json verbatim", () => {
    expect(emit(false)).toBe(IN_WORKSPACE_PACKAGE_JSON_NO_SLOT);
  });
});

describe("generateReadme", () => {
  it.each(SHAPES)("points at the CLI outside a workspace for %s", (shape) => {
    const out = readme(shape, false);
    expect(out).toContain("lore-plugin build");
    expect(out).toContain("lore-plugin dev");
    expect(out).toContain("lore-plugin pack");
  });

  // Installation goes through the app, not by copying into the plugins
  // directory; the README has to say so or authors follow the path alone.
  it.each(SHAPES)(
    "tells the author to install from the Plugins screen for %s",
    (shape) => {
      const out = readme(shape, false);
      expect(out).toContain("Plugins screen");
      expect(out).toContain("Add plugin → zip");
    }
  );

  // In-workspace the repo's own script builds every plugin and compiles the
  // main tier with tsc; the CLI is for plugins living outside the repository.
  it.each(SHAPES)("stays off the CLI in-workspace for %s", (shape) => {
    const out = readme(shape, true);
    expect(out).not.toContain("lore-plugin build");
    expect(out).not.toContain("lore-plugin dev");
    expect(out).not.toContain("lore-plugin pack");
  });

  it.each(SHAPES)(
    "documents the workspace build scripts in-workspace for %s",
    (shape) => {
      const out = readme(shape, true);
      expect(out).toContain("pnpm build:plugins");
      expect(out).toContain("pnpm dev -- /path/to/repository");
    }
  );

  // Outside a workspace there is no repo root, so `pnpm build:plugins` and the
  // host's own `pnpm dev -- <repo>` would be instructions the reader cannot
  // follow. The scaffold's own `pnpm dev` script is a different command.
  it.each(SHAPES)(
    "omits the workspace-only commands outside a workspace for %s",
    (shape) => {
      const out = readme(shape, false);
      expect(out).not.toContain("pnpm build:plugins");
      expect(out).not.toContain("pnpm dev --");
    }
  );

  // The scaffold's scripts are the primary spelling; `pnpm pack` is pnpm's own
  // tarball command, so the README must never tell an author to run it.
  it.each(SHAPES)(
    "drives the scaffold through its own scripts outside a workspace for %s",
    (shape) => {
      const out = readme(shape, false);

      expect(out).toContain("pnpm build");
      expect(out).toContain("pnpm dev");
      expect(out).toContain("pnpm package");
      // \b: "pnpm package" is fine; the pnpm built-in "pnpm pack" is not.
      expect(out).not.toMatch(/pnpm pack\b/);
    }
  );

  // In-workspace there are no such scripts — the repo's build does the work.
  // `pnpm build` and `pnpm dev` are not checked: the workspace section's own
  // `pnpm build:plugins` and `pnpm dev -- <repo>` contain both as substrings.
  it.each(SHAPES)(
    "stays off the scaffold scripts in-workspace for %s",
    (shape) => {
      expect(readme(shape, true)).not.toContain("pnpm package");
    }
  );

  it.each(SHAPES)(
    "names the caller-supplied discovery directory outside a workspace for %s",
    (shape) => {
      expect(readme(shape, false)).toContain(PLUGINS_DIR);
    }
  );

  // The build now fails on a type error, so the earlier claim that it does not
  // type-check would send an author looking for the wrong cause.
  it.each(SHAPES)(
    "describes the build's type-check and its escape hatch for %s",
    (shape) => {
      const out = readme(shape, false);

      expect(out).toContain(
        "`pnpm build` type-checks `src/` against `tsconfig.json`"
      );
      expect(out).toContain("--no-typecheck");
      expect(out).not.toContain("does not type-check");
    }
  );

  // The generated package.json already declares EDS, so the README no longer
  // has to tell the author to add it.
  it.each(SHAPES)("does not ask the author to add EDS for %s", (shape) => {
    expect(readme(shape, false)).not.toContain("@epicgames/eds-react");
  });

  it.each(SHAPES)("stays off the build flags in-workspace for %s", (shape) => {
    expect(readme(shape, true)).not.toContain("--no-typecheck");
  });
});

// package.json declares plugin.renderer: "dist/renderer.js" for a slot shape,
// so the build step has to name the artifact the host will look for.
describe("generateReadme renderer build step", () => {
  const SLOT_SHAPES = SHAPES.filter((shape) => shape !== "backend only");

  it.each(SLOT_SHAPES)("names the renderer bundle for %s", (shape) => {
    const out = readme(shape, false);

    expect(out).toContain("src/renderer.tsx");
    expect(out).toContain("dist/renderer.js");
    expect(out).toContain("ESM");
  });

  it.each(SLOT_SHAPES)("names the externals subpath for %s", (shape) => {
    expect(readme(shape, false)).toContain(`${SDK_PACKAGE_NAME}/externals`);
  });

  it.each(SLOT_SHAPES)(
    "numbers the steps without a gap or repeat for %s",
    (shape) => {
      const numbers = [...readme(shape, false).matchAll(/^(\d+)\. /gm)].map(
        ([, digits]) => Number(digits)
      );

      expect(numbers).toEqual([1, 2, 3, 4, 5]);
    }
  );

  // No renderer.tsx is generated for the backend-only shape, so naming one
  // would point the author at a file that does not exist.
  it("omits the renderer detail for the backend-only shape", () => {
    const out = generateReadme({
      pluginId: PLUGIN_ID,
      shape: "backend only",
      inWorkspace: false,
      pluginsDir: PLUGINS_DIR,
    });

    expect(out).not.toContain("dist/renderer.js");
    expect(out).not.toContain(`${SDK_PACKAGE_NAME}/externals`);
    expect([...out.matchAll(/^(\d+)\. /gm)].map(([, d]) => Number(d))).toEqual([
      1, 2, 3, 4, 5,
    ]);
  });

  it.each(SHAPES)(
    "stays silent about the renderer in-workspace for %s",
    (shape) => {
      expect(readme(shape, true)).not.toContain("dist/renderer.js");
    }
  );
});
