// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The `build` command: bundles the plugin in the named directory into dist/.
// The plugin's own tsconfig.json is checked first, with noEmit forced, so a
// type error refuses the build before anything is written; esbuild then emits
// both tiers, staged beside dist/ and copied in only once every tier has
// succeeded. The whole body is exported as `buildOnce` so `dev` re-runs it
// per change rather than reimplementing the refusals.

import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import path from "node:path";

import { build as esbuild } from "esbuild";

import { PLUGIN_EXTERNALS } from "../../externals";
import { describeManifestError, parseManifest } from "../../manifest";
import { CliCommandError } from "../args";
import { edsIconBarrelPlugin, sdkPackageDir } from "../esbuildPlugins";
import { isDirectory } from "../fsHelpers";
import { log, warn } from "../log";
import {
  assertDeclaredOutputs,
  assertEngineRange,
  MAIN_OUTPUT,
  RENDERER_OUTPUT,
} from "../manifestChecks";
import { assertPagesAreSplitOut } from "../rendererSplitCheck";
import { assertNotSymlink } from "../symlinks";
import { expandHome } from "../target";
import { typeCheck } from "../typecheck";

import type { BuildCommandOptions } from "../args";
import type { BuildFailure, BuildOptions, Metafile, Plugin } from "esbuild";

const SDK_PACKAGE_NAME = "@lore-vcs/desktop-plugins-sdk";

// Taken from the manifest-check constants rather than spelled again, so the
// staged name and the path the manifest must declare cannot drift apart.
const MAIN_FILE = path.basename(MAIN_OUTPUT);
const RENDERER_FILE = path.basename(RENDERER_OUTPUT);

// Where the renderer entry's split chunks land, relative to dist/. Its own
// subdirectory so the whole thing is one owned output: chunk names carry a
// content hash, so a stale one collides with nothing and would otherwise
// survive every rebuild and ride into the archive pack writes.
const CHUNKS_DIR = "chunks";

// The host provides the SDK root at runtime — a bundled copy would be a second
// module instance and defeat the loader's caching — and `electron` is the host
// binary. Everything else is bundled, SDK subpaths included: the host's loader
// redirects only the exact root specifier, and `lore-plugin pack` ships no
// node_modules for a subpath require() to resolve against. `platform: "node"`
// already externalizes Node builtins.
const MAIN_EXTERNALS = ["electron"];

// Not in `external`: esbuild treats a package name there as covering its
// subpaths too, so the root has to be externalized by exact match instead.
const sdkRootExternalPlugin: Plugin = {
  name: "sdk-root-external",
  setup(build) {
    build.onResolve({ filter: /^@lore-vcs\/desktop-plugins-sdk$/ }, () => ({
      path: SDK_PACKAGE_NAME,
      external: true,
    }));
  },
};

// A CJS dependency bundled into a renderer tier (e.g. use-sync-external-store,
// pulled in by react-redux) calls require("react"). React is externalized, so
// esbuild's ESM output routes that through its __require stub, which throws
// "Dynamic require of react is not supported" in the renderer (no global
// require). Declaring a module-local `require` that resolves the React
// externals to their ESM instances satisfies esbuild's __require (it reads the
// free `require` identifier) with no global pollution. react-dom/client gets
// its own import: createRoot and hydrateRoot are not on react-dom.
const RENDERER_REQUIRE_SHIM = [
  'import * as __ext_react from "react";',
  'import * as __ext_react_dom from "react-dom";',
  'import * as __ext_react_dom_client from "react-dom/client";',
  "const require = (id) => {",
  '  if (id === "react") return __ext_react.default ?? __ext_react;',
  '  if (id === "react-dom") return __ext_react_dom.default ?? __ext_react_dom;',
  '  if (id === "react-dom/client")',
  "    return __ext_react_dom_client.default ?? __ext_react_dom_client;",
  "  throw new Error('Dynamic require of \"' + id + '\" is not supported');",
  "};",
].join("\n");

// Icon names are user input (import specifiers), hence the null prototype.
type UnverifiedIcons = Record<string, true>;

type MetafileListener = (metafile: Metafile) => void;

interface RendererTier {
  readonly pluginDir: string;
  readonly outDir: string;
  readonly minify: boolean;
  readonly sourcemap: RendererSourcemap;
  readonly onMetafile: MetafileListener | undefined;
  readonly unverifiedIcons: UnverifiedIcons;
}

// Installed plugins ship no sourcemaps, so their stacks are never mapped;
// keepNames keeps function and component names readable in error and React
// component stacks.
const RENDERER_MINIFY_OPTIONS: BuildOptions = { minify: true, keepNames: true };

function isBuildFailure(error: unknown): boolean {
  return (
    error instanceof Error && Array.isArray((error as BuildFailure).errors)
  );
}

// Flat and non-recursive: a directory under src/pages is shared code for the
// pages, not a page of its own.
function findFlatEntries(pluginDir: string, subdir: string): string[] {
  const sourceDir = path.join(pluginDir, "src", subdir);
  if (!isDirectory(sourceDir)) return [];

  const entries: string[] = [];
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    // Bundling a vitest file as a plugin entry drags vitest, and whatever the
    // test reaches across the workspace, into the plugin's dist/.
    if (entry.name.includes(".test.")) continue;
    entries.push(path.join(sourceDir, entry.name));
  }

  return entries;
}

function rendererEntry(pluginDir: string): string | undefined {
  const srcDir = path.join(pluginDir, "src");

  for (const name of ["renderer.tsx", "renderer.ts"]) {
    const candidate = path.join(srcDir, name);
    if (existsSync(candidate)) return candidate;
  }

  return undefined;
}

// Where to look for a package the host provides rather than the plugin
// bundling it — EDS for icon verification, typescript for the check. The
// plugin's own install first, then the SDK's: a plugin that depends on either
// directly should be measured against its copy, not the CLI's.
function hostPackageSearchPaths(pluginDir: string): string[] {
  const sdkDir = sdkPackageDir();
  return sdkDir === undefined ? [pluginDir] : [pluginDir, sdkDir];
}

function sharedEsmOptions({
  pluginDir,
  minify,
  sourcemap,
  unverifiedIcons,
}: RendererTier): BuildOptions {
  return {
    ...(minify ? RENDERER_MINIFY_OPTIONS : {}),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    sourcemap,
    jsx: "automatic",
    jsxImportSource: "react",
    external: [...PLUGIN_EXTERNALS],
    plugins: [
      edsIconBarrelPlugin(hostPackageSearchPaths(pluginDir), (icon) => {
        unverifiedIcons[icon] = true;
      }),
    ],
    logLevel: "warning",
    banner: { js: RENDERER_REQUIRE_SHIM },
  };
}

async function buildMain(
  pluginDir: string,
  outDir: string,
  onMetafile: MetafileListener | undefined
): Promise<void> {
  const entry = path.join(pluginDir, "src", "main.ts");
  if (!existsSync(entry)) {
    throw new CliCommandError(`No src/main.ts in ${pluginDir}`);
  }

  log("esbuild src/main.ts -> dist/main.js");

  // CJS because the loader reaches the main tier through require(), which is
  // what makes its SDK caching and bridge seeding work.
  const result = await esbuild({
    entryPoints: [entry],
    outfile: path.join(outDir, MAIN_FILE),
    bundle: true,
    format: "cjs",
    platform: "node",
    target: "es2022",
    sourcemap: "linked",
    logLevel: "warning",
    external: MAIN_EXTERNALS,
    plugins: [sdkRootExternalPlugin],
    metafile: true,
  });
  onMetafile?.(result.metafile);
}

async function buildFlatBundles(
  tier: RendererTier,
  subdir: string
): Promise<void> {
  const { pluginDir, outDir } = tier;
  const entries = findFlatEntries(pluginDir, subdir);
  if (entries.length === 0) return;

  log(`esbuild ${entries.length} ${subdir} -> dist/${subdir}/`);

  const result = await esbuild({
    ...sharedEsmOptions(tier),
    entryPoints: entries,
    outdir: path.join(outDir, subdir),
    metafile: true,
  });
  tier.onMetafile?.(result.metafile);
}

async function buildWorkerBundles(tier: RendererTier): Promise<void> {
  const { pluginDir, outDir, minify, sourcemap, onMetafile } = tier;
  const entries = findFlatEntries(pluginDir, "workers");
  if (entries.length === 0) return;

  log(`esbuild ${entries.length} workers -> dist/workers/`);

  const result = await esbuild({
    ...(minify ? RENDERER_MINIFY_OPTIONS : {}),
    entryPoints: entries,
    outdir: path.join(outDir, "workers"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    sourcemap,
    logLevel: "warning",
    metafile: true,
  });
  onMetafile?.(result.metafile);
}

// esbuild resolves symlinks while resolving imports, so the metafile names
// every input through its realpath. The lexical path would miss the pages of
// any plugin reached through a symlinked parent — /var on macOS — and the
// split check would pass by matching nothing.
function realPathOrSelf(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
}

// Split, unlike the other tiers: a lazySlot(() => import("./pages/x")) page is
// only a deferred download if esbuild emits it as a chunk, and `outdir` +
// `entryNames` rather than `outfile` is what lets it, while keeping the entry
// at dist/renderer.js where the manifest points.
async function buildRendererEntry(tier: RendererTier): Promise<void> {
  const { pluginDir, outDir } = tier;
  const entry = rendererEntry(pluginDir);
  if (entry === undefined) return;

  log(`esbuild src/${path.basename(entry)} -> dist/renderer.js`);

  const result = await esbuild({
    ...sharedEsmOptions(tier),
    entryPoints: [entry],
    outdir: outDir,
    entryNames: "[name]",
    chunkNames: `${CHUNKS_DIR}/[name]-[hash]`,
    splitting: true,
    metafile: true,
  });

  tier.onMetafile?.(result.metafile);

  assertPagesAreSplitOut({
    metafile: result.metafile,
    baseDir: process.cwd(),
    entryOutputPath: path.join(outDir, RENDERER_FILE),
    pagesDir: realPathOrSelf(path.join(pluginDir, "src", "pages")),
  });
}

// Every directory this build writes into, checked before the first write so a
// refusal leaves dist/ exactly as it was. resources/ is flattened into dist/,
// so each of its top-level entries is an output path too. The owned files are
// listed as well because removeOwnedOutputs would otherwise unlink a link at
// one of them whose tier this build does not stage, and a link in dist/ is
// refused everywhere else.
function assertOutputsNotSymlinked(pluginDir: string): void {
  const outputs = [
    "dist",
    "dist/pages",
    "dist/workers",
    `dist/${CHUNKS_DIR}`,
    "dist/vendor",
    `dist/${MAIN_FILE}`,
    `dist/${MAIN_FILE}.map`,
    `dist/${RENDERER_FILE}`,
    `dist/${RENDERER_FILE}.map`,
  ];

  const resourcesDir = path.join(pluginDir, "resources");
  if (isDirectory(resourcesDir)) {
    for (const entry of readdirSync(resourcesDir)) {
      outputs.push(`dist/${entry}`);
    }
  }

  for (const rel of outputs) {
    assertNotSymlink(path.join(pluginDir, ...rel.split("/")), rel, "build");
  }
}

// The pre-write check covers the output directories; what the merge writes is
// every staged file, and a link planted at any of those paths — or at a
// directory on the way to one — would send the copy outside the plugin.
// Directories are checked before their contents so an intermediate link is
// reported by its own path, and the whole set is checked before the first
// copy, so a refusal leaves dist/ as it was.
function assertStagedDestinationsNotSymlinked(
  stagingDir: string,
  distDir: string
): void {
  // The pre-write check ran before the type check and the tiers; dist/ itself
  // could have become a link since, and a link at the root would make every
  // lstat of a not-yet-existing child return ENOENT.
  assertNotSymlink(distDir, "dist", "build");

  function walk(relDir: string): void {
    const entries = readdirSync(path.join(stagingDir, relDir), {
      withFileTypes: true,
    });

    for (const entry of entries) {
      const rel = path.join(relDir, entry.name);
      assertNotSymlink(
        path.join(distDir, rel),
        `dist/${rel.split(path.sep).join("/")}`,
        "build"
      );

      if (entry.isDirectory()) walk(rel);
    }
  }

  walk("");
}

// Sequenced after the symlink walk so a refusal leaves dist/ byte-identical;
// rmSync unlinks a link rather than following it, so the walk's lstats are the
// only ones needed. force because a tier the plugin no longer builds is the
// case this exists for.
function removeOwnedOutputs(distDir: string): void {
  const owned = [
    MAIN_FILE,
    `${MAIN_FILE}.map`,
    RENDERER_FILE,
    `${RENDERER_FILE}.map`,
    "pages",
    "workers",
    CHUNKS_DIR,
  ];

  for (const rel of owned) {
    rmSync(path.join(distDir, rel), { recursive: true, force: true });
  }
}

// resources/ CONTENTS are flattened into dist/ — the prefix is a source-layout
// affordance and the served URL does not include it. vendor/ keeps its prefix
// so provenance is obvious from the served URL, segregating prebuilt upstream
// artifacts from authored plugin output. The logs name dist/ because that is
// the destination the author sees; outDir is where this build stages it.
function copyStaticResources(pluginDir: string, outDir: string): void {
  const resourcesDir = path.join(pluginDir, "resources");
  if (isDirectory(resourcesDir)) {
    log("copy resources/ -> dist/ (flatten)");
    cpSync(resourcesDir, outDir, { recursive: true });
  }

  const vendorDir = path.join(pluginDir, "vendor");
  if (isDirectory(vendorDir)) {
    log("copy vendor/ -> dist/vendor/");
    cpSync(vendorDir, path.join(outDir, "vendor"), { recursive: true });
  }
}

// "external" still writes the .map for local debugging, but the bundle carries
// no sourceMappingURL: pack strips maps, and a dangling comment makes the
// host's dev server log a failed source-map load for every installed plugin.
// "linked" is for in-tree plugins, whose maps the host's dev server serves
// beside the bundle.
export type RendererSourcemap = "linked" | "external";

export interface BuildOnceOptions {
  readonly typecheck: boolean;
  // Renderer tiers only. dev turns it off: its bundles carry no
  // sourceMappingURL, so the author reads the raw output in DevTools.
  readonly minify: boolean;
  // Renderer tiers only; the main tier is always linked.
  readonly sourcemap: RendererSourcemap;
  // Where the type check resolves typescript, which it then loads and runs.
  // Defaults to the plugin first, so an author checks with their own version;
  // a caller building a plugin it does not trust passes its own install.
  readonly typescriptFrom?: readonly string[];
  // Called with each esbuild build's metafile (main, pages, renderer entry),
  // so a caller can see what went into the bundles. Output is staged, so a
  // later tier can still fail the build after a call.
  readonly onMetafile?: MetafileListener;
}

// Returns the manifest id, so a caller that repeats the build can name what it
// rebuilt without parsing the manifest a second time.
export async function buildOnce(
  pluginDir: string,
  options: BuildOnceOptions
): Promise<string> {
  if (!isDirectory(pluginDir)) {
    throw new CliCommandError(`Not a directory: ${pluginDir}`);
  }

  const result = parseManifest(pluginDir, "dev");
  if (!result.ok) {
    throw new CliCommandError(describeManifestError(result.error));
  }

  const { manifest } = result;
  const pluginId = manifest.id;
  log(`building ${pluginId} in ${pluginDir}`);

  // Everything that can refuse the build runs before the first write, so a
  // refusal leaves dist/ exactly as it was — a failed rebuild must not break
  // an installed plugin.
  assertEngineRange(pluginDir, manifest);
  assertDeclaredOutputs(pluginDir, manifest);
  assertOutputsNotSymlinked(pluginDir);

  if (options.typecheck) {
    typeCheck(
      pluginDir,
      options.typescriptFrom ?? hostPackageSearchPaths(pluginDir)
    );
  }

  // Staged so a tier that fails has never touched dist/ — a broken rebuild of
  // an installed plugin must leave it loadable. A sibling of dist/, at the same
  // depth: esbuild writes sourcemap `sources` relative to the outfile
  // (../src/main.ts), so only a staging dir one level under the plugin dir
  // keeps the maps resolving once they are copied in.
  const stagingDir = mkdtempSync(path.join(pluginDir, ".dist-"));

  // process.exit() skips every pending finally — dev's SIGINT handler calls it
  // mid-rebuild — but "exit" listeners still run synchronously, so this is the
  // one hook that reliably removes the staging dir on that path.
  const removeStaging = (): void => {
    rmSync(stagingDir, { recursive: true, force: true });
  };
  process.on("exit", removeStaging);

  const tier: RendererTier = {
    pluginDir,
    outDir: stagingDir,
    minify: options.minify,
    sourcemap: options.sourcemap,
    onMetafile: options.onMetafile,
    unverifiedIcons: Object.create(null) as UnverifiedIcons,
  };

  try {
    await buildMain(pluginDir, stagingDir, tier.onMetafile);
    // Pages, then the renderer entry — the host's order.
    await buildFlatBundles(tier, "pages");
    await buildWorkerBundles(tier);
    await buildRendererEntry(tier);

    warnAboutUnverifiedIcons(tier.unverifiedIcons);
    copyStaticResources(pluginDir, stagingDir);

    const distDir = path.join(pluginDir, "dist");
    assertStagedDestinationsNotSymlinked(stagingDir, distDir);

    // Only what the build owns is replaced; the rest of dist/ is merged over,
    // so a bundle whose source was renamed or deleted cannot linger while a
    // file the author placed there survives the rebuild.
    removeOwnedOutputs(distDir);
    cpSync(stagingDir, distDir, { recursive: true });
  } catch (error) {
    // esbuild has already printed every diagnostic (logLevel: "warning"), so
    // letting it reach the shell would print the same errors again as a raw
    // exception dump.
    if (isBuildFailure(error)) throw new CliCommandError("Build failed.");
    throw error;
  } finally {
    removeStaging();
    process.off("exit", removeStaging);
  }

  log(`built ${pluginId}`);

  return pluginId;
}

export async function runBuild(options: BuildCommandOptions): Promise<void> {
  const pluginDir = path.resolve(process.cwd(), expandHome(options.dir));
  await buildOnce(pluginDir, {
    typecheck: options.typecheck,
    minify: true,
    sourcemap: "external",
  });
}

// A name the barrel does not export fails at link time in the host with
// nothing the author can act on, so the names taken on trust are listed here.
function warnAboutUnverifiedIcons(unverifiedIcons: UnverifiedIcons): void {
  const icons = Object.keys(unverifiedIcons).sort();
  if (icons.length === 0) return;

  warn(
    `could not verify ${icons.length} EDS icon import(s) ` +
      `(@epicgames/eds-react not found): ${icons.join(", ")}`
  );
}
