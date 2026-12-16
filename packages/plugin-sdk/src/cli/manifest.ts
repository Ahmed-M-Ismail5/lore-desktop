// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Generators for the non-source files a scaffolded plugin needs.
// No filesystem I/O — every template is inlined here.

import type { AllowedPluginField } from "../manifest/parseManifest";
import type { SlotTag } from "../slots";
import type { PluginShape } from "./templates";

// What a scaffold outside this workspace depends on. Must track the SDK's own
// version: a caret range on a release (^0.1.0) does not admit a prerelease,
// so while the SDK ships as 0.1.0-rc.N the range has to name the rc.
export const PUBLISHED_SDK_RANGE = "^0.1.0-rc.8";

// Must match the EDS range the host itself depends on, since the host is what
// supplies EDS to the plugin at runtime.
export const PUBLISHED_EDS_RANGE = "^3.12.0";

export interface PackageJsonOptions {
  readonly pluginId: string;
  readonly hasSlot: boolean;
  // Resolved by the caller: "workspace:^" inside this repo, a published range
  // outside it.
  readonly sdkDependency: string;
  // In-workspace the repo root already provides the toolchain; out of tree the
  // scaffold has to declare it itself.
  readonly inWorkspace: boolean;
}

// Keyed by the loader's own allowed-field list, so a field the host would
// reject cannot be scaffolded.
type PluginBlock = Partial<Record<AllowedPluginField, unknown>> & {
  main: string;
  renderer?: string;
  access: string[];
};

export function generatePackageJson({
  pluginId,
  hasSlot,
  sdkDependency,
  inWorkspace,
}: PackageJsonOptions): string {
  const plugin: PluginBlock = {
    main: "dist/main.js",
    ...(hasSlot ? { renderer: "dist/renderer.js" } : {}),
    access: [],
  };

  // The SDK is a build tool here: the host supplies its own copy at runtime and
  // the zip ships no node_modules. Likewise react is externalised from the
  // bundle, so it is a devDependency for JSX types only.
  const devDependencies = {
    ...(hasSlot ? { "@epicgames/eds-react": PUBLISHED_EDS_RANGE } : {}),
    "@lore-vcs/desktop-plugins-sdk": sdkDependency,
    "@types/node": "^22.0.0",
    ...(hasSlot ? { "@types/react": "^19.2.7", react: "^19.2.0" } : {}),
    typescript: "^5.8.3",
  };

  // EDS is supplied by the host too. Declaring it as a peer, as the plugin
  // guide asks, records which EDS versions the plugin expects without
  // implying it ships its own copy; the matching devDependency gives the types.
  const peerDependencies = { "@epicgames/eds-react": PUBLISHED_EDS_RANGE };

  // `lore-plugin` is the bin the SDK devDependency installs, so these run the same
  // SDK version the plugin builds against — no global install.
  const scripts = {
    build: "lore-plugin build",
    dev: "lore-plugin dev",
    // Not `pack`: `pnpm pack` is a pnpm built-in and wins over a script of the
    // same name. Builds first because pack zips dist/ as it is, and a dist/
    // left by `dev` is unminified.
    package: "lore-plugin build && lore-plugin pack",
  };

  const manifest = {
    name: pluginId,
    version: "0.1.0",
    description: `Lore Desktop plugin: ${pluginId}`,
    private: true,
    engines: {
      lore: ">=0.9.0-0 <1.0.0",
    },
    ...(inWorkspace
      ? { devDependencies: { "@lore-vcs/desktop-plugins-sdk": sdkDependency } }
      : {
          scripts,
          ...(hasSlot ? { peerDependencies } : {}),
          devDependencies,
        }),
    plugin,
  };

  return `${JSON.stringify(manifest, null, 2)}\n`;
}

// pnpm refuses to run dependency build scripts it has not been told about —
// a warning on pnpm 10, exit 1 from pnpm 12 — and esbuild's install script is
// how it fetches its platform binary. The `pnpm` field in package.json is no
// longer read; pnpm-workspace.yaml is where `pnpm approve-builds` writes.
export function generatePnpmWorkspace(): string {
  return "allowBuilds:\n  esbuild: true\n";
}

// dist/ is build output; .dist-*/ is staging for build, normally removed but
// can persist after interrupted builds. Zips not listed: authors may commit them.
export function generateGitignore(): string {
  return "node_modules/\ndist/\n.dist-*/\n";
}

// Out of tree. esbuild emits every tier, so this only type-checks, and bundler
// resolution is what lets it check the renderer tier too. In-tree plugins get
// the same options from packages/plugins/tsconfig.base.json instead.
export function generateTsconfig(): string {
  return `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022", "DOM"],
    "jsx": "react-jsx",
    "types": ["node"],
    "noEmit": true,
    "strict": true,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "resolveJsonModule": true,
    "isolatedModules": true
  },
  // Checked by \`lore-plugin build\`, emitted by esbuild — hence noEmit.
  // Bundler resolution is what resolves the SDK's \`exports\` and
  // @epicgames/eds-react/icons/*.
  "include": ["src/**/*"],
  "exclude": ["dist", "node_modules", "**/__tests__"]
}
`;
}

// In the Lore Desktop repository. basePath is the POSIX path from the plugin
// directory to packages/plugins/tsconfig.base.json, which holds the options
// and the files to check, so a plugin adds only what it needs.
export function generateWorkspaceTsconfig(basePath: string): string {
  return `{
  // The shared check-only settings, and which files are checked, come from the
  // base; add this plugin's own options here.
  "extends": ${JSON.stringify(basePath)}
}
`;
}

export interface ReadmeOptions {
  readonly pluginId: string;
  readonly shape: PluginShape;
  readonly slotTag?: SlotTag;
  // Resolved by the caller: the repo's build scripts only exist inside the
  // workspace, and pluginsDir is an environment lookup this module stays out of.
  readonly inWorkspace: boolean;
  readonly pluginsDir: string;
}

function developmentSection(
  inWorkspace: boolean,
  pluginsDir: string,
  hasSlot: boolean
): string[] {
  if (inWorkspace) {
    return [
      "## Development",
      "",
      "```bash",
      "# Build all plugins (from repo root)",
      "pnpm build:plugins",
      "",
      "# Run the app in dev mode",
      "pnpm dev -- /path/to/repository",
      "```",
      "",
    ];
  }

  const lines = [
    "## Development",
    "",
    "1. Install dependencies with `pnpm install`.",
    "2. Bundle `src/` into `dist/` with `pnpm build` (the `build` script runs",
    "   `lore-plugin build`).",
  ];

  if (hasSlot) {
    lines.push(
      "   The renderer tier is bundled as ESM — `src/renderer.tsx` to",
      "   `dist/renderer.js` — leaving the specifiers exported from",
      "   `@lore-vcs/desktop-plugins-sdk/externals` external for the host to",
      "   supply at runtime."
    );
  }

  lines.push(
    "3. For a live loop run `pnpm dev` instead: it rebuilds `dist/` on",
    "   every save, and the app reloads a linked plugin folder (Plugins →",
    "   Add plugin → Link a plugin folder (development)) in place.",
    "4. Zip it with `pnpm package` — named `package` rather than `pack`,",
    "   because `pack` is already pnpm's own command and takes precedence. It",
    "   runs a production build first (minified, unlike `pnpm dev`), then",
    "   writes `<scope>-<name>-<version>.zip` for installing through the",
    "   app's Plugins screen.",
    "5. Install it from the app's Plugins screen (Add plugin → zip). Installed",
    `   plugins live under \`${pluginsDir}\`; a built plugin placed there`,
    "   directly is discovered too.",
    "",
    "`pnpm build` type-checks `src/` against `tsconfig.json` before bundling",
    "and fails on any type error; `pnpm build --no-typecheck` bundles anyway.",
    "Spelled out, the three scripts are `lore-plugin build`, `lore-plugin dev`",
    "and `lore-plugin build && lore-plugin pack`, run through the bin the SDK",
    "devDependency installs.",
    ""
  );

  return lines;
}

export function generateReadme({
  pluginId,
  shape,
  slotTag,
  inWorkspace,
  pluginsDir,
}: ReadmeOptions): string {
  const lines = [
    `# ${pluginId}`,
    "",
    "Lore Desktop plugin scaffolded with `lore-plugin`.",
    "",
    "## Shape",
    "",
    `\`${shape}\``,
    "",
  ];

  if (slotTag) {
    lines.push("## Slot", "", `\`${slotTag}\``, "");
  }

  lines.push(
    ...developmentSection(inWorkspace, pluginsDir, slotTag !== undefined)
  );

  return lines.join("\n");
}
