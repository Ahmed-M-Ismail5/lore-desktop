// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  generateTsconfig,
  generateWorkspaceTsconfig,
  PUBLISHED_SDK_RANGE,
} from "../manifest";
import { planFiles } from "../plan";
import { parsePluginId } from "../pluginName";
import { userPluginsDir } from "../target";

import type { SlotTag } from "../../slots";
import type { PluginShape } from "../templates";

type PlannedFile = ReturnType<typeof planFiles>[number];

const SDK_PACKAGE_NAME = "@lore-vcs/desktop-plugins-sdk";

const WORKSPACE_RANGE = "workspace:^";
const SDK_RANGES = [WORKSPACE_RANGE, PUBLISHED_SDK_RANGE];

const PLUGIN_ID = "@acme/my-plugin";
const SLOT_TAG: SlotTag = "toolbar.main";

const PACKAGE_JSON = "package.json";
const TSCONFIG = "tsconfig.json";
const README = "README.md";
const SRC_CONTRACT = path.join("src", "contract.ts");
const SRC_MAIN = path.join("src", "main.ts");
const SRC_RENDERER = path.join("src", "renderer.tsx");
const SRC_SLOT = path.join("src", "MyPluginSlotContribution.tsx");
const SRC_PAGE = path.join("src", "pages", "MyPluginPage.tsx");

const ALWAYS_PLANNED = [PACKAGE_JSON, TSCONFIG, README];
const BACKEND_FILES = [...ALWAYS_PLANNED, SRC_CONTRACT, SRC_MAIN];

interface ShapeCase {
  readonly shape: PluginShape;
  readonly slotTag: SlotTag | undefined;
  readonly count: number;
  readonly expected: readonly string[];
}

const SHAPE_CASES: readonly ShapeCase[] = [
  {
    shape: "backend only",
    slotTag: undefined,
    count: 5,
    expected: BACKEND_FILES,
  },
  {
    shape: "backend + slot contribution",
    slotTag: SLOT_TAG,
    count: 7,
    expected: [...BACKEND_FILES, SRC_RENDERER, SRC_SLOT],
  },
  {
    shape: "backend + slot + page",
    slotTag: SLOT_TAG,
    count: 8,
    expected: [...BACKEND_FILES, SRC_RENDERER, SRC_SLOT, SRC_PAGE],
  },
];

// pascalCase treats a dot as a word delimiter and a TypeScript identifier
// cannot start with a digit, so neither id reaches a filename verbatim.
const IDENTIFIER_CASES = [
  { pluginId: PLUGIN_ID, pascal: "MyPlugin" },
  { pluginId: "@acme/my.plugin", pascal: "MyPlugin" },
  { pluginId: "@acme/3d-viewer", pascal: "Plugin3dViewer" },
] as const;

interface PlanOverrides {
  readonly pluginId?: string;
  readonly sdkDependency?: string;
  readonly inWorkspace?: boolean;
}

// Mirrors main(): the name planFiles receives is the parsed half of the id.
function nameOf(pluginId: string): string {
  const parsed = parsePluginId(pluginId);
  if (!parsed) {
    throw new Error(`the CLI's own validator rejects ${pluginId}`);
  }
  return parsed.name;
}

// Where packages/plugins/@scope/name sits relative to the shared base.
const IN_TREE_PLACEMENT = { tsconfigBase: "../../tsconfig.base.json" };

function planFor(
  shape: PluginShape,
  slotTag: SlotTag | undefined,
  overrides: PlanOverrides = {}
): PlannedFile[] {
  const pluginId = overrides.pluginId ?? PLUGIN_ID;
  return planFiles(
    { pluginId, shape, slotTag },
    nameOf(pluginId),
    overrides.sdkDependency ?? WORKSPACE_RANGE,
    (overrides.inWorkspace ?? true) ? IN_TREE_PLACEMENT : undefined
  );
}

function relPaths(files: readonly PlannedFile[]): string[] {
  return files.map((file) => file.relPath);
}

function contentsOf(files: readonly PlannedFile[], relPath: string): string {
  const entry = files.find((file) => file.relPath === relPath);
  if (!entry) {
    throw new Error(`the plan has no ${relPath}`);
  }
  return entry.contents;
}

interface GeneratedManifest {
  devDependencies?: Record<string, string>;
  plugin: Record<string, unknown>;
}

function manifestOf(files: readonly PlannedFile[]): GeneratedManifest {
  return JSON.parse(contentsOf(files, PACKAGE_JSON)) as GeneratedManifest;
}

describe("planFiles file set", () => {
  it.each(SHAPE_CASES)(
    "plans exactly $count files for $shape",
    ({ shape, slotTag, count, expected }) => {
      const files = planFor(shape, slotTag);

      expect(files).toHaveLength(count);
      expect(relPaths(files)).toEqual([...expected]);
    }
  );

  it.each(SHAPE_CASES)(
    "plans the manifest, tsconfig and readme for $shape",
    ({ shape, slotTag }) => {
      const planned = relPaths(planFor(shape, slotTag));

      for (const relPath of ALWAYS_PLANNED) {
        expect(planned).toContain(relPath);
      }
    }
  );

  // An empty or partly empty plan would satisfy a set assertion alone, and the
  // writer would create a plugin the host cannot load.
  it.each(SHAPE_CASES)(
    "plans non-empty contents for every file in $shape",
    ({ shape, slotTag, count }) => {
      const files = planFor(shape, slotTag);

      expect(files).toHaveLength(count);
      expect(files.filter((file) => file.contents.trim() === "")).toEqual([]);
    }
  );

  it("plans no renderer, slot component or page for the backend-only shape", () => {
    const planned = relPaths(planFor("backend only", undefined));

    expect(planned).not.toContain(SRC_RENDERER);
    expect(
      planned.filter((relPath) => /SlotContribution|Page\.tsx$/.test(relPath))
    ).toEqual([]);
  });

  it("adds the renderer and slot component but no page for a slot shape", () => {
    const planned = relPaths(planFor("backend + slot contribution", SLOT_TAG));

    expect(planned).toContain(SRC_RENDERER);
    expect(planned).toContain(SRC_SLOT);
    expect(planned).not.toContain(SRC_PAGE);
    expect(planned.filter((relPath) => relPath.endsWith("Page.tsx"))).toEqual(
      []
    );
  });

  it("adds the renderer, the slot component and the page for a slot + page", () => {
    const planned = relPaths(planFor("backend + slot + page", SLOT_TAG));

    expect(planned).toContain(SRC_RENDERER);
    expect(planned).toContain(SRC_SLOT);
    expect(planned).toContain(SRC_PAGE);
  });
});

// writeScaffold joins every relPath onto the target directory, and the host
// rejects an absolute or traversing path in a manifest.
function isSafeRelativePath(candidate: string): boolean {
  return (
    candidate !== "" &&
    !path.isAbsolute(candidate) &&
    !candidate.split(/[\\/]/).includes("..")
  );
}

describe("planFiles pnpm-workspace.yaml", () => {
  const WORKSPACE_FILE = "pnpm-workspace.yaml";

  it.each(SHAPE_CASES)(
    "plans it and .gitignore outside a workspace for $shape, allowing esbuild's build",
    ({ shape, slotTag, count }) => {
      const files = planFor(shape, slotTag, { inWorkspace: false });

      expect(files).toHaveLength(count + 2);
      expect(contentsOf(files, WORKSPACE_FILE)).toContain("esbuild: true");
    }
  );

  // pnpm takes the nearest pnpm-workspace.yaml as the workspace root, so one
  // inside packages/plugins/<name> would turn `pnpm install` run there into a
  // separate install instead of the repo's.
  it.each(SHAPE_CASES)(
    "omits it inside the workspace for $shape",
    ({ shape, slotTag }) => {
      expect(
        relPaths(planFor(shape, slotTag, { inWorkspace: true }))
      ).not.toContain(WORKSPACE_FILE);
    }
  );
});

describe("planFiles .gitignore", () => {
  const GITIGNORE_FILE = ".gitignore";

  it.each(SHAPE_CASES)(
    "plans it outside a workspace for $shape",
    ({ shape, slotTag }) => {
      const files = planFor(shape, slotTag, { inWorkspace: false });

      expect(contentsOf(files, GITIGNORE_FILE)).toBe(
        "node_modules/\ndist/\n.dist-*/\n"
      );
    }
  );

  it.each(SHAPE_CASES)(
    "omits it inside the workspace for $shape",
    ({ shape, slotTag }) => {
      expect(
        relPaths(planFor(shape, slotTag, { inWorkspace: true }))
      ).not.toContain(GITIGNORE_FILE);
    }
  );
});

describe("planFiles paths", () => {
  const CASES = IDENTIFIER_CASES.flatMap(({ pluginId }) =>
    SHAPE_CASES.map((shapeCase) => ({ ...shapeCase, pluginId }))
  );

  it.each(CASES)(
    "plans only relative, non-traversing paths for $shape / $pluginId",
    ({ shape, slotTag, count, pluginId }) => {
      const planned = relPaths(planFor(shape, slotTag, { pluginId }));

      expect(planned).toHaveLength(count);
      expect(planned.filter((relPath) => !isSafeRelativePath(relPath))).toEqual(
        []
      );
    }
  );
});

describe("planFiles manifest", () => {
  const CASES = SDK_RANGES.flatMap((sdkDependency) =>
    SHAPE_CASES.map((shapeCase) => ({ ...shapeCase, sdkDependency }))
  );

  it.each(CASES)(
    "lands the $sdkDependency range verbatim in the manifest for $shape",
    ({ shape, slotTag, sdkDependency }) => {
      const { devDependencies } = manifestOf(
        planFor(shape, slotTag, { sdkDependency })
      );

      expect(devDependencies?.[SDK_PACKAGE_NAME]).toBe(sdkDependency);
    }
  );

  // Absence, not undefined: the host reads the key's presence to decide whether
  // to load a renderer tier at all.
  it("declares no renderer entry for the backend-only shape", () => {
    const { plugin } = manifestOf(planFor("backend only", undefined));

    expect("renderer" in plugin).toBe(false);
  });

  it.each(SHAPE_CASES.filter(({ slotTag }) => slotTag !== undefined))(
    "declares the renderer entry for $shape",
    ({ shape, slotTag }) => {
      const { plugin } = manifestOf(planFor(shape, slotTag));

      expect(plugin.renderer).toBe("dist/renderer.js");
    }
  );

  // Out of tree the scaffold is the only thing that can supply the toolchain;
  // in-workspace the repo root already has it.
  it("declares devDependencies only outside the workspace", () => {
    const outOfTree = manifestOf(
      planFor("backend + slot + page", SLOT_TAG, { inWorkspace: false })
    );
    const inWorkspace = manifestOf(
      planFor("backend + slot + page", SLOT_TAG, { inWorkspace: true })
    );

    expect(outOfTree.devDependencies?.typescript).toBe("^5.8.3");
    expect(inWorkspace.devDependencies?.typescript).toBeUndefined();
  });
});

describe("planFiles tsconfig", () => {
  function tsconfigFor(inWorkspace: boolean): string {
    return contentsOf(
      planFor("backend + slot + page", SLOT_TAG, { inWorkspace }),
      TSCONFIG
    );
  }

  it("plans the standalone type-checking config outside the workspace", () => {
    expect(tsconfigFor(false)).toBe(generateTsconfig());
  });

  // In the repository the options live in packages/plugins/tsconfig.base.json,
  // so the plugin's own file only extends it.
  it("plans a config extending the shared base inside the workspace", () => {
    expect(tsconfigFor(true)).toBe(
      generateWorkspaceTsconfig(IN_TREE_PLACEMENT.tsconfigBase)
    );
  });
});

describe("planFiles readme", () => {
  it("documents the workspace build scripts inside the workspace", () => {
    const out = contentsOf(
      planFor("backend + slot + page", SLOT_TAG, { inWorkspace: true }),
      README
    );

    expect(out).toContain("pnpm build:plugins");
  });

  it("names the discovery directory instead outside the workspace", () => {
    const out = contentsOf(
      planFor("backend + slot + page", SLOT_TAG, { inWorkspace: false }),
      README
    );

    expect(out).not.toContain("pnpm build:plugins");
    expect(out).toContain(userPluginsDir());
  });
});

const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const RELATIVE_SPECIFIER = /["'](\.\/[^"']+)["']/g;

function relativeSpecifiers(contents: string): string[] {
  return [...contents.matchAll(RELATIVE_SPECIFIER)].map(
    ([, specifier]) => specifier
  );
}

describe("planFiles filenames", () => {
  it.each(IDENTIFIER_CASES)(
    "names $pluginId's components after the $pascal identifier form",
    ({ pluginId, pascal }) => {
      const planned = relPaths(
        planFor("backend + slot + page", SLOT_TAG, { pluginId })
      );

      expect(planned).toContain(
        path.join("src", `${pascal}SlotContribution.tsx`)
      );
      expect(planned).toContain(path.join("src", "pages", `${pascal}Page.tsx`));
    }
  );

  it.each(IDENTIFIER_CASES)(
    "gives $pluginId component stems that are TypeScript identifiers",
    ({ pluginId }) => {
      const stems = relPaths(
        planFor("backend + slot + page", SLOT_TAG, { pluginId })
      )
        .filter(
          (relPath) => relPath.endsWith(".tsx") && relPath !== SRC_RENDERER
        )
        .map((relPath) => path.basename(relPath, ".tsx"));

      expect(stems).toHaveLength(2);
      expect(stems.filter((stem) => !TS_IDENTIFIER.test(stem))).toEqual([]);
    }
  );

  // The agreement that matters: a filename derived differently from the
  // specifier the generated source imports yields an unresolvable module.
  const CASES = IDENTIFIER_CASES.flatMap(({ pluginId }) =>
    SHAPE_CASES.map((shapeCase) => ({ ...shapeCase, pluginId }))
  );

  it.each(CASES)(
    "resolves every relative import to another planned file for $shape / $pluginId",
    ({ shape, slotTag, pluginId }) => {
      const files = planFor(shape, slotTag, { pluginId });
      const planned = relPaths(files);
      const specifiers = files
        .filter((file) => file.relPath.startsWith(`src${path.sep}`))
        .flatMap((file) => relativeSpecifiers(file.contents));

      expect(specifiers.length).toBeGreaterThan(0);

      const unresolved = specifiers.filter((specifier) => {
        const stem = path.join("src", specifier.slice(2));
        return (
          !planned.includes(`${stem}.ts`) && !planned.includes(`${stem}.tsx`)
        );
      });

      expect(unresolved).toEqual([]);
    }
  );
});
