// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Proves what a scaffolded plugin's author does first: for every out-of-tree
// shape, the generated tsconfig.json and devDependencies are on their own
// sufficient for `lore-plugin build` with the type check on, and the build
// emits exactly the tiers the generated manifest declares.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CliCommandError } from "../args";
import { runBuild } from "../commands/build";
import { PUBLISHED_SDK_RANGE } from "../manifest";
import { planFiles } from "../plan";
import { parsePluginId } from "../pluginName";
import { writeScaffold } from "../scaffold";
import { SHAPES } from "../templates";
import {
  linkSdk,
  linkTypedDeps,
  rejection,
  removeTempDirs,
  silenceLog,
  tempDir,
  TYPECHECK_TIMEOUT_MS,
} from "./pluginFixture";

import type { SlotTag } from "../../slots";
import type { Answers } from "../plan";
import type { PluginShape } from "../templates";

const PLUGIN_ID = "@acme/scaffold-check";

const SLOT_TAG: SlotTag = "toolbar.main";

// The toolchain the generated manifest declares as devDependencies out of tree;
// the SDK devDependency is linked separately. All four are linked for every shape: the backend-only shape declares neither
// react nor its typings, and linking a typing it does not import cannot make a
// check pass that would otherwise fail, whereas a missing one would fail as an
// unresolved module instead of the thing under test.
const SCAFFOLD_DEV_DEPS = [
  "typescript",
  "@types/node",
  "react",
  "@types/react",
];

interface ShapeCase {
  readonly shape: PluginShape;
  readonly slotTag: SlotTag | undefined;
}

// Mirrors promptUser(): the backend-only shape is the one that is never asked
// for a slot, and a slot is what adds the renderer tier.
const SHAPE_CASES: readonly ShapeCase[] = SHAPES.map((shape) => ({
  shape,
  slotTag: shape === "backend only" ? undefined : SLOT_TAG,
}));

beforeEach(() => {
  silenceLog();
  // Deliberately pass-through: a type error here is the failure this test
  // exists to catch, and tsc's diagnostics are the only account of it.
  vi.spyOn(console, "error");
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTempDirs();
});

// Mirrors runCreate(): planFiles receives the parsed half of the id.
function pluginName(pluginId: string): string {
  const parsed = parsePluginId(pluginId);
  if (!parsed) {
    throw new Error(`the CLI's own validator rejects ${pluginId}`);
  }
  return parsed.name;
}

// The real writer, so what is built is what `create` puts on disk. It refuses
// an existing directory, hence a fresh child of the temp dir. The SDK is a
// real dependency of the scaffold, so it is linked rather than stubbed: the
// check resolves the types behind its `exports` subpaths.
function scaffold(answers: Answers): string {
  const pluginDir = path.join(tempDir("lore-scaffold-"), "plugin");
  writeScaffold(
    pluginDir,
    planFiles(
      answers,
      pluginName(answers.pluginId),
      PUBLISHED_SDK_RANGE,
      undefined
    )
  );
  linkSdk(pluginDir);
  linkTypedDeps(pluginDir, SCAFFOLD_DEV_DEPS);
  return pluginDir;
}

describe("a scaffolded out-of-tree plugin", () => {
  it.each(SHAPE_CASES)(
    "type-checks against its own tsconfig and builds for $shape",
    async ({ shape, slotTag }) => {
      const pluginDir = scaffold({ pluginId: PLUGIN_ID, shape, slotTag });

      await runBuild({
        command: "build",
        dir: pluginDir,
        help: false,
        typecheck: true,
      });

      expect(existsSync(path.join(pluginDir, "dist", "main.js"))).toBe(true);
      expect(existsSync(path.join(pluginDir, "dist", "renderer.js"))).toBe(
        slotTag !== undefined
      );
    },
    TYPECHECK_TIMEOUT_MS
  );
});

describe("a scaffolded plugin page", () => {
  const RENDERER = path.join("src", "renderer.tsx");
  const LAZY_PAGE = /lazySlot\(\(\) => import\("(\.\/[^"]+)"\)\)/;

  function scaffoldWithPage(): string {
    return scaffold({
      pluginId: PLUGIN_ID,
      shape: "backend + slot + page",
      slotTag: SLOT_TAG,
    });
  }

  function build(pluginDir: string): Promise<void> {
    return runBuild({
      command: "build",
      dir: pluginDir,
      help: false,
      typecheck: false,
    });
  }

  it("is split out of the renderer entry", async () => {
    const pluginDir = scaffoldWithPage();

    await build(pluginDir);

    const renderer = readFileSync(
      path.join(pluginDir, "dist", "renderer.js"),
      "utf8"
    );
    expect(renderer).not.toContain("scaffold-check-page");
    expect(readdirSync(path.join(pluginDir, "dist", "chunks"))).not.toEqual([]);
  });

  // The split check only covers modules under src/pages/, so this fails the
  // build only if the scaffold puts its page there.
  it("fails the build when the renderer entry imports it statically", async () => {
    const pluginDir = scaffoldWithPage();
    const rendererPath = path.join(pluginDir, RENDERER);
    const source = readFileSync(rendererPath, "utf8");
    const pageSpecifier = LAZY_PAGE.exec(source)?.[1];
    expect(pageSpecifier).toBeDefined();
    writeFileSync(
      rendererPath,
      `import StaticPage from "${pageSpecifier}";\n` +
        source.replace(LAZY_PAGE, "StaticPage")
    );

    const error = await rejection(build(pluginDir));

    expect(error).toBeInstanceOf(CliCommandError);
    expect(error.message).toMatch(/inlines page module/);
  });

  // The page is renderer-tier .tsx: an emitting CommonJS config had to
  // exclude it, so this fails only while the generated config checks it. The
  // in-workspace scaffold plans the same tsconfig (plan.test.ts).
  it(
    "fails the type check on an error in the page",
    async () => {
      const pluginDir = scaffoldWithPage();
      const pagesDir = path.join(pluginDir, "src", "pages");
      const [page] = readdirSync(pagesDir);
      expect(page).toMatch(/\.tsx$/);
      writeFileSync(
        path.join(pagesDir, page),
        readFileSync(path.join(pagesDir, page), "utf8") +
          `\nexport const notANumber: number = "page type error";\n`
      );

      const error = await rejection(
        runBuild({
          command: "build",
          dir: pluginDir,
          help: false,
          typecheck: true,
        })
      );

      expect(error).toBeInstanceOf(CliCommandError);
      expect(error.message).toMatch(/Type check failed with 1 error/);
    },
    TYPECHECK_TIMEOUT_MS
  );
});
